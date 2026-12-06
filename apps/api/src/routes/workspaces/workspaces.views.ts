/** Workspace records as the API answers them: summaries, details, attempts, events and create replies. */

import {
  WorkspaceConflictError,
  type CreateWorkspaceResponse,
  type WorkspaceAttemptSummary,
  type WorkspaceDetails,
  type WorkspaceEvent,
  type WorkspaceEventType,
  type WorkspaceSummary,
} from "@sealant/api-contracts";
import {
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
} from "@sealant/db";
import {
  processUserCapability,
  resolveWorkspaceError,
  resolveWorkspacePublishedImage,
  resolveWorkspacePublication,
  resolveWorkspaceRuntime,
  resolveWorkspacePhase,
  resolveWorkspaceStatus,
  type WorkspaceSshGatewayConfig,
} from "@sealant/workspaces";
import { Effect } from "effect";

import { ApiEnv, type ApiSettings } from "../../config/service.js";
import { resolveWorkspaceSshGatewayConfig } from "../../lib/workspace-ssh-gateway.js";
import { currentWorkspaceRuntime } from "./current-runtime.js";
import {
  type WorkspaceAttemptRecord,
  type WorkspaceAttemptSnapshotRecord,
  type WorkspaceBuildJobRecord,
  type WorkspaceEventDraft,
  type WorkspaceRecord,
  type WorkspaceRunLinkRecord,
  type WorkspaceRuntimeInstanceRecord,
  executorIsRetained,
  latestDate,
  mapStoredWorkspaceStatus,
  personLayoutContext,
  resolveStoredWorkspaceName,
  toIsoString,
  withInternalError,
} from "./workspaces.shared.js";

export const mapWorkspaceAttemptSummary = (
  env: ApiSettings,
  link: WorkspaceRunLinkRecord,
  attempt: WorkspaceAttemptRecord,
  latestJob: WorkspaceBuildJobRecord,
  runtimeInstance: WorkspaceRuntimeInstanceRecord,
  sshGatewayConfig: WorkspaceSshGatewayConfig | undefined,
  retained: boolean,
): WorkspaceAttemptSummary => {
  const runtime = resolveWorkspaceRuntime(runtimeInstance, {
    workspaceId: link.workspaceId,
    ...(sshGatewayConfig === undefined ? {} : { sshGateway: sshGatewayConfig }),
    retained,
  });
  const publication = resolveWorkspacePublication(latestJob);
  const publishedImage = resolveWorkspacePublishedImage(
    latestJob,
    personLayoutContext(env, runtimeInstance?.adapter),
  );
  const error = resolveWorkspaceError(latestJob, runtimeInstance);
  const startedAt = attempt.startedAt ?? latestJob?.startedAt;
  const finishedAt = attempt.finishedAt ?? latestJob?.finishedAt;

  return {
    attemptId: attempt.id,
    relation: link.relation,
    status: resolveWorkspaceStatus({
      attempt,
      ...(latestJob === undefined ? {} : { latestJob }),
      ...(runtimeInstance === undefined ? {} : { runtimeInstance }),
      retained,
    }),
    triggerType: attempt.triggerType,
    ...(attempt.triggerRef === null ? {} : { triggerRef: attempt.triggerRef }),
    ...(runtime === undefined ? {} : { runtime }),
    ...(publishedImage === undefined ? {} : { publishedImage }),
    ...(publication === undefined ? {} : { publication }),
    ...(error === undefined ? {} : { error }),
    ...(latestJob === undefined ? {} : { spec: latestJob.requestPayload }),
    queuedAt: attempt.queuedAt.toISOString(),
    createdAt: attempt.createdAt.toISOString(),
    updatedAt: attempt.updatedAt.toISOString(),
    linkedAt: link.linkedAt.toISOString(),
    ...(toIsoString(startedAt) === undefined ? {} : { startedAt: toIsoString(startedAt) }),
    ...(toIsoString(finishedAt) === undefined ? {} : { finishedAt: toIsoString(finishedAt) }),
    ...(attempt.durationMs === null ? {} : { durationMs: attempt.durationMs }),
  };
};

const toEventId = (input: {
  readonly workspaceId: string;
  readonly attemptId?: string;
  readonly type: WorkspaceEventType;
  readonly occurredAt: Date;
}): string => {
  return [
    input.workspaceId,
    input.attemptId ?? "workspace",
    input.type,
    input.occurredAt.getTime(),
  ].join(":");
};

export const toEventResponse = (input: WorkspaceEventDraft): WorkspaceEvent => {
  return {
    eventId: toEventId(input),
    workspaceId: input.workspaceId,
    ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
    type: input.type,
    occurredAt: input.occurredAt.toISOString(),
    ...(input.message === undefined ? {} : { message: input.message }),
    ...(input.data === undefined ? {} : { data: input.data }),
  };
};

export const mapWorkspaceSummary = (
  env: ApiSettings,
  workspace: WorkspaceRecord,
  attempt: WorkspaceAttemptRecord | undefined,
  latestJob: WorkspaceBuildJobRecord,
  runtimeInstance: WorkspaceRuntimeInstanceRecord,
  sshGatewayConfig: WorkspaceSshGatewayConfig | undefined,
  /** `executorIsRetained` for the latest run: status and runtime read `retained`. */
  retained: boolean,
): WorkspaceSummary => {
  const resolvedRuntime = resolveWorkspaceRuntime(runtimeInstance, {
    workspaceId: workspace.id,
    ...(sshGatewayConfig === undefined ? {} : { sshGateway: sshGatewayConfig }),
    retained,
  });
  // The executor carries the launch identity and control scope its create named (recorded on
  // its attempt); the scope the runtime recorded is the one it mounted.
  const sameRun = attempt !== undefined && attempt.id === runtimeInstance?.runId;
  const launchId = sameRun ? attempt.launchId : null;
  const controlScope = resolvedRuntime?.controlScope ?? (sameRun ? attempt.controlScope : null);
  const runtime =
    resolvedRuntime === undefined
      ? resolvedRuntime
      : {
          ...resolvedRuntime,
          ...(launchId === null ? {} : { launchId }),
          ...(controlScope === null || controlScope === undefined ? {} : { controlScope }),
        };
  const publication = resolveWorkspacePublication(latestJob);
  const publishedImage = resolveWorkspacePublishedImage(
    latestJob,
    personLayoutContext(env, runtimeInstance?.adapter),
  );
  // From the sealantd of the image the latest launch built; the exec or session asks the daemon.
  const processUser =
    latestJob === undefined
      ? undefined
      : processUserCapability(
          latestJob.resultPayload?.metadata?.imageProbe,
          runtimeInstance?.adapter ?? env.DEFAULT_RUNTIME_ADAPTER,
        );
  const error = resolveWorkspaceError(latestJob, runtimeInstance);
  const updatedAt = latestDate(
    workspace.updatedAt,
    attempt?.updatedAt,
    latestJob?.updatedAt,
    runtimeInstance?.updatedAt,
  );
  const startedAt = attempt?.startedAt ?? latestJob?.startedAt;
  const finishedAt = attempt?.finishedAt ?? latestJob?.finishedAt;
  const status =
    attempt === undefined
      ? mapStoredWorkspaceStatus(workspace.status)
      : resolveWorkspaceStatus({
          attempt,
          ...(latestJob === undefined ? {} : { latestJob }),
          ...(runtimeInstance === undefined ? {} : { runtimeInstance }),
          retained,
        });
  const phase = resolveWorkspacePhase({
    status,
    ...(latestJob === undefined ? {} : { latestJob }),
    ...(runtimeInstance === undefined ? {} : { runtimeInstance }),
  });

  return {
    workspaceId: workspace.id,
    name: resolveStoredWorkspaceName(workspace),
    ownerUserId: workspace.ownerUserId,
    status,
    ...(latestJob === undefined
      ? {}
      : {
          registryId: latestJob.registryId,
          repository: latestJob.repository,
          tag: latestJob.tag,
        }),
    ...(runtime === undefined ? {} : { runtime }),
    ...(publishedImage === undefined ? {} : { publishedImage }),
    ...(publication === undefined ? {} : { publication }),
    ...(processUser === undefined ? {} : { processUser }),
    ...(error === undefined ? {} : { error }),
    ...(phase === undefined ? {} : { phase }),
    createdAt: workspace.createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    ...(toIsoString(startedAt) === undefined ? {} : { startedAt: toIsoString(startedAt) }),
    ...(toIsoString(finishedAt) === undefined ? {} : { finishedAt: toIsoString(finishedAt) }),
    ...(workspace.expiresAt === null ? {} : { expiresAt: workspace.expiresAt.toISOString() }),
  };
};

export const mapWorkspaceDetails = (
  env: ApiSettings,
  workspace: WorkspaceRecord,
  attempt: WorkspaceAttemptRecord | undefined,
  latestJob: WorkspaceBuildJobRecord,
  runtimeInstance: WorkspaceRuntimeInstanceRecord,
  attemptSnapshot: WorkspaceAttemptSnapshotRecord,
  sshGatewayConfig: WorkspaceSshGatewayConfig | undefined,
  retained: boolean,
): WorkspaceDetails => {
  const summary = mapWorkspaceSummary(
    env,
    workspace,
    attempt,
    latestJob,
    runtimeInstance,
    sshGatewayConfig,
    retained,
  );
  const userSpec = attemptSnapshot?.userSpecPayload ?? latestJob?.requestPayload;

  return {
    ...summary,
    ...(userSpec === undefined ? {} : { spec: userSpec }),
  };
};

export const acceptedWorkspaceResponse = (
  workspaceId: string,
  name: string,
  input: {
    readonly registryId: string;
    readonly repository: string;
    readonly tag: string;
  },
): CreateWorkspaceResponse => {
  return {
    workspaceId,
    name,
    status: "queued",
    registryId: input.registryId,
    repository: input.repository,
    tag: input.tag,
  };
};

/**
 * The answer to a create that repeats an earlier one's idempotency key: that workspace, as it is
 * now — its status, its latest run, and its executor once one exists — marked `replayed`.
 */
const replayedWorkspaceResponse = (workspace: WorkspaceRecord) => {
  return Effect.gen(function* () {
    const env = yield* ApiEnv;
    const runId = workspace.latestRunId ?? undefined;
    const attempt =
      runId === undefined
        ? undefined
        : yield* withInternalError(
            (yield* WorkspaceAttemptRepo).getAttemptById(runId),
            "Failed to load the workspace attempt.",
          );
    const latestJob =
      runId === undefined
        ? undefined
        : yield* withInternalError(
            (yield* WorkspaceBuildJobRepo).getLatestJobByRunId(runId),
            "Failed to load the workspace build job.",
          );
    const runtimeInstance =
      runId === undefined
        ? undefined
        : yield* withInternalError(
            (yield* WorkspaceRuntimeInstanceRepo)
              .getRuntimeInstanceByRunId(runId)
              .pipe(Effect.flatMap(currentWorkspaceRuntime)),
            "Failed to load the workspace runtime.",
          );
    const drain =
      runId === undefined
        ? undefined
        : yield* withInternalError(
            (yield* WorkspaceCaptureDrainRepo).getByRunId(runId),
            "Failed to load the workspace capture drain.",
          );
    const summary = mapWorkspaceSummary(
      env,
      workspace,
      attempt,
      latestJob,
      runtimeInstance,
      resolveWorkspaceSshGatewayConfig(env),
      executorIsRetained({
        runtimeInstance,
        retainedAt: drain?.retainedAt,
        captureDrainState: drain?.state,
      }),
    );
    const response: CreateWorkspaceResponse = {
      workspaceId: workspace.id,
      name: summary.name,
      status: summary.status,
      registryId: latestJob?.registryId ?? env.REGISTRY_NAME,
      repository: latestJob?.repository ?? summary.repository ?? workspace.id,
      tag: latestJob?.tag ?? summary.tag ?? "latest",
      ...(runId === undefined ? {} : { runId }),
      ...(summary.runtime === undefined ? {} : { runtime: summary.runtime }),
      replayed: true,
      ...(attempt?.controlScope === null || attempt?.controlScope === undefined
        ? {}
        : { controlScope: attempt.controlScope }),
    };
    return response;
  });
};

/**
 * Whether a workspace an idempotent create made finished its create: it names a latest run and
 * that run has its launch job. A create commits the workspace, its attempt, the link, the
 * snapshot and the job in one transaction, so only a workspace from before that (a create that
 * died between its separate writes) can be half-made.
 */
export const workspaceCreateFinished = (workspace: WorkspaceRecord) =>
  Effect.gen(function* () {
    const runId = workspace.latestRunId;
    if (runId === null) {
      return false;
    }
    const job = yield* withInternalError(
      (yield* WorkspaceBuildJobRepo).getLatestJobByRunId(runId),
      "Failed to load the workspace build job.",
    );
    return job !== undefined;
  });

/**
 * The owner's workspace an earlier create with this idempotency key made, as a replayed answer —
 * or, when that create never finished (a half-made workspace from before creates were atomic),
 * the workspace to finish (`resume`). Keys are scoped to the owner: another owner's workspace is
 * never returned. A workspace made before keys were stored on it is found through its launch
 * job, and only when the owner matches.
 */
export const findIdempotentWorkspace = (idempotencyKey: string, ownerUserId: string) => {
  return Effect.gen(function* () {
    const byKey = yield* withInternalError(
      (yield* WorkspaceRepo).getWorkspaceByIdempotencyKey({ ownerUserId, idempotencyKey }),
      "Failed to load the workspace by idempotency key.",
    );
    if (byKey !== undefined) {
      if (!(yield* workspaceCreateFinished(byKey))) {
        return { resume: byKey } as const;
      }
      return { replay: yield* replayedWorkspaceResponse(byKey) } as const;
    }

    const workspaceBuildJobs = yield* WorkspaceBuildJobRepo;
    const workspaceAttempts = yield* WorkspaceAttemptRepo;
    const existingJob = yield* withInternalError(
      workspaceBuildJobs.getJobByIdempotencyKey(idempotencyKey),
      "Failed to load existing workspace build job by idempotency key.",
    );
    if (existingJob === undefined || existingJob.runId === null) {
      return undefined;
    }
    const existingRun = yield* withInternalError(
      workspaceAttempts.getAttemptById(existingJob.runId),
      "Failed to load existing workspace attempt.",
    );
    if (existingRun === undefined || existingRun.ownerUserId !== ownerUserId) {
      return undefined;
    }
    const existingWorkspace = yield* withInternalError(
      (yield* WorkspaceRepo).getWorkspaceByAttemptId(existingRun.id),
      "Failed to load existing workspace.",
    );
    if (existingWorkspace === undefined)
      return yield* new WorkspaceConflictError({
        message: "The committed create no longer has a workspace.",
      });
    return { replay: yield* replayedWorkspaceResponse(existingWorkspace) } as const;
  });
};

/** The replayed answer of a committed create, or `undefined` when there is none (yet). */
export const maybeReturnExistingIdempotentWorkspace = (
  idempotencyKey: string,
  ownerUserId: string,
) =>
  findIdempotentWorkspace(idempotencyKey, ownerUserId).pipe(
    Effect.map((found) => (found !== undefined && "replay" in found ? found.replay : undefined)),
  );

/** The refusal of a create whose key the owner cancelled. */
export const createCancelledError = (idempotencyKey: string) =>
  new WorkspaceConflictError({
    message: `The create with idempotency key ${idempotencyKey} was cancelled; no create with that key launches. Create with a new key.`,
    code: "create-cancelled",
  });
