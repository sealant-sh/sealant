/** Running commands in a workspace, queued or within the request, and binding its paths. */

import {
  PROCESS_USER_UNSUPPORTED_CODE,
  type BindWorkspaceRequest,
  WorkspaceBadGatewayError,
  WorkspaceBadRequestError,
  WorkspaceConflictError,
  WorkspaceInternalServerError,
  execRunHarnessId,
  type ExecWorkspaceRequest,
  EXEC_SYNC_OUTPUT_LIMIT_BYTES,
  type ExecWorkspaceSyncResponse,
} from "@sealant/api-contracts";
import { CredentialCipher } from "@sealant/credentials";
import { RunRepo, WorkspaceRepo } from "@sealant/db";
import { currentTraceCarrier } from "@sealant/observability";
import { executeExecRun } from "@sealant/telemetry";
import { workspaceBindSchema } from "@sealant/validators";
import { schemaIssues } from "@sealant/validators/schema";
import { type ProcessUserChannel, DaemonConnections, runExecDispatchOf } from "@sealant/workspaces";
import { Duration, Effect, Result, Schema } from "effect";

import { revealed } from "../../config/secrets.js";
import { ApiEnv } from "../../config/service.js";
import { wakeDispatchedRun } from "../../services/control-plane-capabilities/wake.js";
import {
  checkProcessUser,
  processUserNameRefusal,
  processUserOnLegacyRoute,
} from "../process-user.js";
import { mapRun } from "../runs/runs.module.js";
import { resolveDaemonAddress, resolveDaemonInstance } from "../sessions/sessions.module.js";
import { randomId, requireOwnedWorkspace, withInternalError } from "./workspaces.shared.js";
import { loadRecordedSpec } from "./workspaces.validation.js";

interface ExecWorkspaceInput {
  readonly workspaceId: string;
  readonly payload: ExecWorkspaceRequest;
  /** For tests; defaults to the live channel (asked only for an exec as a user). */
  readonly processUserChannel?: ProcessUserChannel;
  /**
   * The request came on `POST /v1/workspaces/:id/exec-as-user`. `user` is honoured only there: on
   * `/exec` it is refused, so a client never learns to send it to a route an older control plane
   * would accept and ignore.
   */
  readonly asUser?: boolean;
}

/**
 * What every exec asks before its run exists, so a refusal leaves nothing behind: the owner, a
 * user only on the as-user route and in Mend's range, and a launched runtime.
 */
const admitExec = (input: ExecWorkspaceInput) =>
  Effect.gen(function* () {
    const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);
    const user = input.payload.user;
    if (user !== undefined && input.asUser !== true) {
      return yield* new WorkspaceConflictError({
        message: processUserOnLegacyRoute(user, `POST /v1/workspaces/${workspace.id}/exec-as-user`),
        code: PROCESS_USER_UNSUPPORTED_CODE,
      });
    }
    if (user !== undefined) {
      const refused = processUserNameRefusal(workspace.id, user);
      if (refused !== undefined) {
        return yield* new WorkspaceConflictError({
          message: refused,
          code: PROCESS_USER_UNSUPPORTED_CODE,
        });
      }
    }
    if (workspace.latestRunId === null) {
      return yield* new WorkspaceConflictError({
        message: `Workspace ${input.workspaceId} has no launched runtime to exec in yet; wait for it to become ready.`,
      });
    }
    return workspace;
  });

/**
 * The workspace's ready executor, reachable from here, and for a user one whose daemon starts a
 * process as them (checked before the run exists); or the refusal that says why not.
 */
const requireReadyExecutor = (
  workspaceId: string,
  user: string | undefined,
  channel: ProcessUserChannel | undefined,
) =>
  Effect.gen(function* () {
    const executor = yield* withInternalError(
      resolveDaemonInstance(workspaceId),
      "Failed to load the workspace runtime.",
    );
    if (executor === undefined) {
      return yield* new WorkspaceConflictError({
        message:
          user === undefined
            ? `Workspace ${workspaceId} has no running executor to exec in.`
            : `Workspace ${workspaceId} has no running executor to run a process as '${user}' in.`,
        code: "workspace-not-running",
      });
    }
    if (user !== undefined) {
      const verdict = yield* checkProcessUser({
        workspaceId,
        instance: executor.instance,
        target: executor.target,
        user,
        ...(channel === undefined ? {} : { channel }),
      });
      if (verdict.kind === "refused") {
        return yield* new WorkspaceConflictError({
          message: verdict.message,
          code: PROCESS_USER_UNSUPPORTED_CODE,
        });
      }
      if (verdict.kind === "unanswered") {
        return yield* new WorkspaceBadGatewayError({ message: verdict.message });
      }
    }
    const target = executor.target;
    if (target === undefined) {
      return yield* new WorkspaceBadGatewayError({
        message: `sealant has no way to reach workspace ${workspaceId}'s executor from here (its control client is not configured for this runtime). Nothing was started.`,
      });
    }
    return {
      instance: executor.instance,
      target,
      asUserRun:
        user === undefined ? undefined : { user, checkedExecutorRunId: executor.instance.runId },
    };
  });

/** The commands as the run executes them: only the fields an exec sends, never the request. */
const execCommands = (payload: ExecWorkspaceRequest) =>
  payload.commands.map((command) => ({
    executable: command.executable,
    args: [...command.args],
    ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
  }));

/**
 * Deterministic exec — run an ordered command list in the workspace, recorded as ONE run (a "check
 * run") on the same run-exec pipeline as harness runs. The run is created with
 * `harnessId: "exec"` and executed asynchronously by the worker under EXEC framing (see
 * `execWorkspaceRequestSchema` for the completed-vs-failed semantics); callers poll
 * `GET /v1/runs/:runId` and read exit codes / output from the run record.
 */
export const execWorkspace = Effect.fn("sealant.workspace.exec")(function* (
  input: ExecWorkspaceInput,
) {
  const workspace = yield* admitExec(input);
  const user = input.payload.user;
  // A run as a user goes to the as-user queue, never the legacy one.
  const asUserRun =
    user === undefined
      ? undefined
      : (yield* requireReadyExecutor(workspace.id, user, input.processUserChannel)).asUserRun;
  const runs = yield* RunRepo;
  const runId = `run_${yield* randomId}`;
  // The run and its dispatch commit together: the run is never `queued` with nothing to execute it.
  const run = yield* withInternalError(
    runs.createRun({
      id: runId,
      workspaceId: workspace.id,
      ownerUserId: input.payload.ownerUserId,
      harnessId: execRunHarnessId,
      mode: "one-shot",
      ...(asUserRun === undefined ? {} : { processUser: asUserRun.user }),
      dispatch: runExecDispatchOf(
        { runId, commands: execCommands(input.payload), ...asUserRun },
        yield* currentTraceCarrier,
      ),
    }),
    "Failed to create the exec run.",
  );
  yield* wakeDispatchedRun(run.id);

  return mapRun(run);
});

/**
 * The bounds of an exec in its request. `admission` bounds the checks before the run exists;
 * `budget`, the SDK's exec budget, is one deadline for the run from its creation to its read
 * back, of which `syncBack` is the credential sync-back's share.
 */
const EXEC_IN_REQUEST_BOUNDS = {
  admission: Duration.minutes(1),
  budget: Duration.minutes(30),
  syncBack: Duration.seconds(30),
} satisfies Record<string, Duration.Input>;

/**
 * Exec in the request, never queued (`POST /v1/workspaces/:id/exec-sync`): `execWorkspace`'s
 * admission, then the run is created, claimed and recorded inside this request with the worker's
 * recording, and the settled run is the answer, with each command's exit and the first
 * `EXEC_SYNC_OUTPUT_LIMIT_BYTES` of its stdout and stderr: completed with the last command's exit
 * code (a nonzero exit is data), or failed, with why, when the machinery broke or the budget ran
 * out. Past its budget, or when the client goes away or the API stops, no further command is sent
 * and the run fails; a command already started is not stopped and may still be running.
 */
export const execWorkspaceInRequest = Effect.fn("sealant.workspace.exec_and_wait")(function* (
  input: ExecWorkspaceInput & {
    /** For tests; defaults to `EXEC_IN_REQUEST_BOUNDS`. */
    readonly bounds?: Partial<Record<keyof typeof EXEC_IN_REQUEST_BOUNDS, Duration.Input>>;
  },
) {
  const env = yield* ApiEnv;
  const bounds = { ...EXEC_IN_REQUEST_BOUNDS, ...input.bounds };
  const { workspace, executor } = yield* admitExec(input).pipe(
    Effect.flatMap((admitted) =>
      requireReadyExecutor(admitted.id, input.payload.user, input.processUserChannel).pipe(
        Effect.map((ready) => ({ workspace: admitted, executor: ready })),
      ),
    ),
    Effect.timeoutOrElse({
      duration: bounds.admission,
      orElse: () =>
        Effect.fail(
          new WorkspaceBadGatewayError({
            message: `Workspace ${input.workspaceId} did not answer the exec's checks in time; nothing was started.`,
          }),
        ),
    }),
  );
  const asUserRun = executor.asUserRun;
  const runId = `run_${yield* randomId}`;
  // As the worker decides: the API always holds a cipher, one that refuses every call without the key.
  const credentialCipher =
    (revealed(env.SEALANT_CREDENTIALS_KEY)?.trim() ?? "") === ""
      ? undefined
      : yield* CredentialCipher;
  const answer = yield* executeExecRun({
    run: {
      id: runId,
      workspaceId: workspace.id,
      ownerUserId: input.payload.ownerUserId,
      harnessId: execRunHarnessId,
      mode: "one-shot",
      ...(asUserRun === undefined ? {} : { processUser: asUserRun.user }),
    },
    executor: {
      target: executor.target,
      attemptId: executor.instance.runId,
      launchCredentialInjections: executor.instance.launchCredentialInjections ?? [],
      ...(credentialCipher === undefined ? {} : { credentialCipher }),
    },
    commands: execCommands(input.payload),
    ...(asUserRun === undefined ? {} : { user: asUserRun.user }),
    budget: bounds.budget,
    syncBackDeadline: bounds.syncBack,
    outputLimitBytes: EXEC_SYNC_OUTPUT_LIMIT_BYTES,
  }).pipe(
    Effect.catchTags({
      ExecRunNotCreatedError: () =>
        Effect.fail(
          new WorkspaceInternalServerError({
            message: "The exec run could not be created; nothing ran, so it is safe to ask again.",
          }),
        ),
      ExecRunUnsettledError: () =>
        Effect.fail(
          new WorkspaceInternalServerError({
            message: `Exec run ${runId}'s outcome could not be recorded, and its commands may have run; do not run them again.`,
          }),
        ),
      ExecRunUnreadableError: () =>
        Effect.fail(
          new WorkspaceInternalServerError({
            message: `Exec run ${runId} settled but could not be read back; its commands may have run, so read it at GET /v1/runs/${runId} rather than running them again.`,
          }),
        ),
    }),
  );
  return { run: mapRun(answer.run), results: answer.commands } satisfies ExecWorkspaceSyncResponse;
});

/**
 * Bind (sealantd ADR-0014): point a standby workspace's working directory, or a bindable extra
 * mount, at one subdirectory of its root. Synchronous over the daemon's control connection; the
 * resulting set of live bindings is recorded on the workspace so every relaunch re-applies it.
 */
export const bindWorkspace = Effect.fn("sealant.workspace.bind")(function* (input: {
  readonly workspaceId: string;
  readonly payload: BindWorkspaceRequest;
}) {
  const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);
  if (workspace.latestRunId === null) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has no launched runtime to bind in yet; wait for it to become ready.`,
    });
  }
  const spec = yield* loadRecordedSpec(workspace.id, workspace.latestRunId);
  const mountPath = input.payload.mountPath ?? spec.runtime.workingDirectory;
  const bindable =
    (spec.sources.workspace.kind === "standby" && mountPath === spec.runtime.workingDirectory) ||
    spec.sources.mounts.some((mount) => mount.bindable && mount.mountPath === mountPath);
  if (!bindable) {
    return yield* new WorkspaceBadRequestError({
      message: `${mountPath} is not a bindable mount of workspace ${input.workspaceId}: only a standby working directory or a mount declared bindable can be bound.`,
    });
  }
  const subpath = input.payload.subpath.trim();
  if (subpath !== "") {
    const parsed = Schema.decodeUnknownResult(workspaceBindSchema)(
      { mountPath, subpath },
      { errors: "all" },
    );
    if (Result.isFailure(parsed)) {
      return yield* new WorkspaceBadRequestError({
        message: `Invalid bind: ${schemaIssues(parsed.failure)
          .map((issue) => issue.message)
          .join("; ")}`,
      });
    }
  }
  const address = yield* resolveDaemonAddress(workspace.id).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  if (address === undefined) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has no ready runtime to bind in.`,
    });
  }
  const connections = yield* DaemonConnections;
  yield* connections
    .withSession(address, (daemon) => daemon.bindMount(mountPath, subpath))
    .pipe(
      Effect.mapError(
        (error) =>
          new WorkspaceConflictError({
            message: `The workspace runtime refused the bind: ${error.message}`,
          }),
      ),
    );
  const binds = [
    ...workspace.binds.filter((bind) => bind.mountPath !== mountPath),
    ...(subpath === "" ? [] : [{ mountPath, subpath }]),
  ];
  const workspaces = yield* WorkspaceRepo;
  yield* withInternalError(
    workspaces.setWorkspaceBinds({ id: workspace.id, binds }),
    "Failed to record the workspace bindings.",
  );
  return { binds };
});
