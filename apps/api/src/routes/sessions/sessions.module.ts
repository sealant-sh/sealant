import { createHash, randomUUID } from "node:crypto";

import {
  isResourceDomainId,
  NOT_A_PERSON,
  PROCESS_USER_UNSUPPORTED_CODE,
  RequestRefusedError,
  SessionBadGatewayError,
  SessionBadRequestError,
  SessionConflictError,
  SessionForbiddenError,
  SessionInternalServerError,
  SessionNotFoundError,
  SessionUnauthorizedError,
  type CloseSessionRequest,
  type CreateSessionRequest,
  type GetSessionOutputQuery,
  type ListSessionsQuery,
  type ListSessionsResponse,
  type SessionAuthorizationHeaders,
  type SessionInputRequest,
  type SessionOutputResponse,
  type SessionResizeRequest,
  type SessionSignalRequest,
  type SessionWire,
} from "@sealant/api-contracts";
import {
  AccessTokenRepo,
  ControlPlaneEventBus,
  RunRepo,
  WorkspaceAttemptRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceSessionRepo,
  type AccessTokenScope,
  type RunExit,
  type WorkspaceSession,
} from "@sealant/db";
import { TelemetryQuery } from "@sealant/telemetry";
import {
  type DaemonAddress,
  DaemonConnections,
  type DaemonRpc,
  DaemonSessionId,
  type DaemonSignal,
  daemonSignalFromPosix,
  describeDeliverableSignals,
  SealantControlError,
  sealantTargetForRuntimeInstance,
  PROCESS_USER_CAPABILITY,
  type ProcessUserChannel,
  type SealantTarget,
} from "@sealant/workspaces";
import { Clock, Effect, identity, Stream } from "effect";

import { requestTargetOptions } from "../../services/control-target-options.js";
import { authPosture, servicePrincipals } from "../../services/service-principals.js";
import { internalErrors } from "../internal-error.js";
import {
  checkProcessUser,
  processUserNameRefusal,
  processUserOnLegacyRoute,
  processUserRefusalMessage,
} from "../process-user.js";
/**
 * Sessions route handlers — first-class interactive PTY sessions.
 *
 * ARCHITECTURE: daemon PTY sessions are DAEMON-OWNED (they survive control-connection drops; only
 * stream attachments are connection-scoped), so every verb here rides a SHORT-LIVED per-request
 * daemon connection — the API stays stateless and any instance can serve any session. Output has
 * two homes: the daemon's session output journal (its newest 32 MiB, lossless), which the attach
 * socket and the output stream follow (`session-output.ts`), and the run's record, which the
 * telemetry ingester (worker) writes (redacted upstream, sequence-keyed, byte-exact) and which
 * serves the range endpoint and whatever the daemon no longer holds.
 *
 * HEAD-LOSS: the daemon telemetry protocol is live-tail (no replay), so `createSession` creates
 * the interactive run FIRST, waits for the worker's ingester to open its epoch (the "recorder is
 * rolling" signal, `run.recording`), and only then opens the PTY — recording starts at byte zero.
 *
 * AUTHORIZATION: three scopes, enforced when a bearer token is presented — `session:read`
 * (status/output), `session:input` (input/resize/signal), `workspace:exec` (create/close).
 * With a SERVICE KEY (services/service-principals.ts) — the owner model
 * applies (ownerUserId in payload/query), matching the rest of the control plane.
 */
import { currentWorkspaceRuntime } from "../workspaces/current-runtime.js";
import type { AdmittedToken } from "./access-token-standing.js";

// StreamKind numerics from the runtime protocol (avoid a runtime dep for constants).
const STREAM_KIND_STDOUT = 2;
const STREAM_KIND_PTY_OUTPUT = 5;
// A session records pty output (PTY mode) or plain stdout (pipe mode — protocol harnesses),
// never both; reading both kinds serves whichever the session actually produced. Scoped by the
// daemon session id so a run's other sessions (exec helpers, shells) never interleave.
export const SESSION_OUTPUT_STREAM_KINDS: readonly number[] = [
  STREAM_KIND_STDOUT,
  STREAM_KIND_PTY_OUTPUT,
];
// Daemon ControlErrorCode.SESSION_NOT_FOUND — the session is already gone daemon-side.
const DAEMON_SESSION_NOT_FOUND = 8;

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 32;
const DEFAULT_TERM = "xterm-256color";
// How long createSession waits for the telemetry ingester to start recording, and how often it
// checks without an event, in case the event listen is down.
const RECORDER_WAIT_TIMEOUT = "15 seconds";
const RECORDER_RECHECK_EVERY = "2 seconds";
// How long closeSession waits for the settle evidence (processExited) to be ingested.
const EXIT_WAIT_TIMEOUT_MS = 5_000;
const EXIT_WAIT_INTERVAL_MS = 250;

const toErrorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

const { withInternalError } = internalErrors(
  (message) => new SessionInternalServerError({ message }),
);

// ---------------------------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------------------------

export interface SessionPrincipal {
  readonly ownerUserId: string;
  /** Set when a bearer token narrowed the principal to one workspace. */
  readonly workspaceId?: string;
  /** A user access token's scopes; absent for a service key or an open API, which hold them all. */
  readonly tokenScopes?: readonly AccessTokenScope[];
  /** The user access token the caller presented; a connection held open on it ends when it lapses. */
  readonly token?: AdmittedToken;
}

/**
 * Resolves the caller for a session endpoint. A presented bearer token is authoritative: it must
 * exist, be unexpired/unrevoked, and carry `requiredScope` — its owner (and optional workspace
 * narrowing) become the principal. Without a token the request is refused, unless this process
 * runs the explicit development exception (`SEALANT_ALLOW_OPEN_API`), where the caller-asserted
 * ownerUserId applies. The transport gate admits the session surface on ANY bearer, header or
 * `?token=`, so this function must never read "no Authorization header" as "trusted caller".
 */
export const authorize = (input: {
  readonly headers: SessionAuthorizationHeaders;
  readonly requiredScope: AccessTokenScope;
  readonly assertedOwnerUserId: string | undefined;
}) =>
  Effect.gen(function* () {
    // The raw session routes (WebSocket, SSE, forwards) read ownerUserId from the query string
    // themselves, past the contract's PersonId.
    if (input.assertedOwnerUserId !== undefined && isResourceDomainId(input.assertedOwnerUserId)) {
      return yield* new RequestRefusedError({ message: `ownerUserId ${NOT_A_PERSON}` });
    }
    const header = input.headers.authorization?.trim();
    if (header === undefined || header.length === 0) {
      if (authPosture.kind !== "open") {
        return yield* new SessionUnauthorizedError({
          message: "Present a user access token or a service key as a bearer token.",
        });
      }
      if (input.assertedOwnerUserId === undefined) {
        return yield* new SessionBadRequestError({
          message: "ownerUserId is required when no bearer token is presented.",
        });
      }
      return { ownerUserId: input.assertedOwnerUserId } satisfies SessionPrincipal;
    }

    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (match === null || match[1] === undefined) {
      return yield* new SessionUnauthorizedError({
        message: "Malformed Authorization header (expected: Bearer <token>).",
      });
    }
    const secret = match[1].trim();
    // A service principal (Mend) acts on behalf of the asserted owner — same as no token.
    if (servicePrincipals.matches(secret)) {
      if (input.assertedOwnerUserId === undefined) {
        return yield* new SessionBadRequestError({
          message: "ownerUserId is required when authenticating as a service principal.",
        });
      }
      return { ownerUserId: input.assertedOwnerUserId } satisfies SessionPrincipal;
    }
    const tokenHash = createHash("sha256").update(secret).digest("hex");

    const tokens = yield* AccessTokenRepo;
    const token = yield* withInternalError(
      tokens.getTokenByHash(tokenHash),
      "Failed to look up access token.",
    );
    if (token === undefined || token.revokedAt !== null) {
      return yield* new SessionUnauthorizedError({ message: "Unknown or revoked access token." });
    }
    if (token.expiresAt !== null && token.expiresAt.getTime() < Date.now()) {
      return yield* new SessionUnauthorizedError({ message: "Access token has expired." });
    }
    if (!token.scopes.includes(input.requiredScope)) {
      return yield* new SessionForbiddenError({
        message: `Access token lacks the required scope: ${input.requiredScope}.`,
      });
    }

    return {
      ownerUserId: token.ownerUserId,
      ...(token.workspaceId === null ? {} : { workspaceId: token.workspaceId }),
      tokenScopes: token.scopes,
      token: { id: token.id, expiresAt: token.expiresAt },
    } satisfies SessionPrincipal;
  }).pipe(Effect.map((principal): SessionPrincipal => principal));

// ---------------------------------------------------------------------------------------------
// Shared lookups
// ---------------------------------------------------------------------------------------------

// The lookups and the settle check below run on every poll of a session or its output stream and
// each takes well under a millisecond, so they make no span of their own: their queries sit
// directly under the request. Only a settle that writes gets one (`sealant.session.settle`).

/** Uniform 404 on owner or token-workspace mismatch — existence is not leaked. */
export const requireSession = Effect.fnUntraced(function* (
  sessionId: string,
  principal: SessionPrincipal,
) {
  const sessions = yield* WorkspaceSessionRepo;
  const session = yield* withInternalError(
    sessions.getSessionById(sessionId),
    "Failed to load session.",
  );
  if (
    session === undefined ||
    session.ownerUserId !== principal.ownerUserId ||
    (principal.workspaceId !== undefined && session.workspaceId !== principal.workspaceId)
  ) {
    return yield* new SessionNotFoundError({ message: `Session not found: ${sessionId}` });
  }
  return session;
});

/** Resolve the workspace's live daemon target (docker adapter, ready instance). */
export const resolveDaemonTarget = (workspaceId: string) =>
  resolveDaemonInstance(workspaceId).pipe(Effect.map((resolved) => resolved?.target));

/** The workspace's live daemon as `DaemonConnections` reaches it; undefined as for the target. */
export const resolveDaemonAddress = (workspaceId: string) =>
  resolveDaemonInstance(workspaceId).pipe(Effect.map(daemonAddressOf));

/** A resolved executor's daemon address, when this process can reach it. */
export const daemonAddressOf = (
  resolved:
    | { readonly instance: { readonly runId: string }; readonly target: SealantTarget | undefined }
    | undefined,
): DaemonAddress | undefined =>
  resolved?.target === undefined
    ? undefined
    : { instance: resolved.instance.runId, target: resolved.target };

/**
 * The workspace's ready executor and how to reach its daemon (`target` undefined when this process
 * has no way to); `undefined` when there is no ready executor.
 */
export const resolveDaemonInstance = Effect.fnUntraced(function* (workspaceId: string) {
  const workspaces = yield* WorkspaceRepo;
  const instances = yield* WorkspaceRuntimeInstanceRepo;
  const workspace = yield* withInternalError(
    workspaces.getWorkspaceById(workspaceId),
    "Failed to load workspace.",
  );
  if (workspace === undefined || workspace.latestRunId === null) {
    return undefined;
  }
  const instance = yield* withInternalError(
    instances
      .getRuntimeInstanceByRunId(workspace.latestRunId)
      .pipe(Effect.flatMap(currentWorkspaceRuntime)),
    "Failed to load workspace runtime.",
  );
  if (instance === undefined || instance.status !== "ready") {
    return undefined;
  }
  return {
    instance,
    target: sealantTargetForRuntimeInstance(instance, yield* requestTargetOptions),
  };
});

/**
 * Run `f` over a pooled connection to the daemon (`DaemonConnections`). Sessions are daemon-owned,
 * so no call here needs a connection of its own: each is one request and its answer.
 */
const withDaemon = <A, E>(address: DaemonAddress, f: (daemon: DaemonRpc) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const connections = yield* DaemonConnections;
    return yield* connections.withSession(address, f);
  });

const isDaemonSessionGone = (error: unknown): boolean =>
  error instanceof SealantControlError && error.code === DAEMON_SESSION_NOT_FOUND;

type OpenedLeader =
  | {
      readonly kind: "found";
      readonly leader: {
        readonly sessionId: string;
        readonly processId: string;
        readonly pid: number;
      };
    }
  | { readonly kind: "absent" }
  | { readonly kind: "unknown"; readonly reason: string };

/**
 * The leader the daemon opened for `runId` (its sessions carry the run as `executionId`), asked
 * again (a connection that broke on the open is not reused): how an open whose answer was lost
 * learns whether it happened.
 */
const findOpenedLeader = (address: DaemonAddress, runId: string) =>
  withDaemon(address, (daemon) => daemon.listSessions).pipe(
    Effect.map((listed): OpenedLeader => {
      const leader = listed.find((summary) => summary.executionId === runId);
      return leader === undefined
        ? { kind: "absent" }
        : {
            kind: "found",
            leader: { sessionId: leader.sessionId, processId: leader.processId, pid: leader.pid },
          };
    }),
    Effect.catch((error) =>
      Effect.succeed<OpenedLeader>({
        kind: "unknown",
        reason: toErrorMessage(error, "daemon error"),
      }),
    ),
  );

// ---------------------------------------------------------------------------------------------
// Settlement — telemetry is the source of truth for how a session ended
// ---------------------------------------------------------------------------------------------

interface ExitEvidence {
  readonly exitCode?: number;
  readonly exitSignal?: number;
}

/**
 * The run's exit from a session's exit evidence: its code, else the signal that ended it, else
 * that nothing recorded how it ended. Never an exit code the program did not have.
 */
const runExitFrom = (evidence: ExitEvidence): RunExit =>
  evidence.exitCode !== undefined
    ? { exitCode: evidence.exitCode }
    : evidence.exitSignal !== undefined
      ? { exitSignal: evidence.exitSignal }
      : { exitUnrecorded: true };

/** Look for the ingested `processExited` event of the session's PTY process. */
const findExitEvidence = Effect.fnUntraced(function* (session: WorkspaceSession) {
  if (session.daemonProcessId === null) {
    return undefined;
  }
  const query = yield* TelemetryQuery;
  const entries = yield* withInternalError(
    Stream.runCollect(query.getTimeline(session.runId, { cases: ["processExited"] })),
    "Failed to read session settle evidence.",
  );
  for (const entry of entries) {
    if (entry.processId !== session.daemonProcessId) {
      continue;
    }
    const ref = entry.ref;
    if (typeof ref === "object" && ref !== null) {
      const record = ref as { exitCode?: unknown; signal?: unknown };
      return {
        ...(typeof record.exitCode === "number" ? { exitCode: record.exitCode } : {}),
        ...(typeof record.signal === "number" ? { exitSignal: record.signal } : {}),
      } satisfies ExitEvidence;
    }
    return {} satisfies ExitEvidence;
  }
  return undefined;
});

/**
 * Settle a session row (and its run) from recorded evidence. DB-only — no daemon roundtrip — so
 * read paths can reconcile on every poll: `processExited` ingested => the session is over and all
 * prior output is durably recorded (the log is ordered). A dead runtime with no exit evidence
 * settles as `failed`.
 */
export const reconcileSession = Effect.fnUntraced(function* (session: WorkspaceSession) {
  if (session.status !== "starting" && session.status !== "running") {
    return session;
  }
  const sessions = yield* WorkspaceSessionRepo;
  const runs = yield* RunRepo;

  const evidence = yield* findExitEvidence(session);
  if (evidence !== undefined) {
    return yield* settleSession(
      session,
      "exited",
      Effect.gen(function* () {
        const updated = yield* withInternalError(
          sessions.markSessionEnded({
            id: session.id,
            status: "exited",
            ...(evidence.exitCode === undefined ? {} : { exitCode: evidence.exitCode }),
            ...(evidence.exitSignal === undefined ? {} : { exitSignal: evidence.exitSignal }),
          }),
          "Failed to settle session.",
        );
        yield* withInternalError(
          runs.markRunCompleted({ id: session.runId, ...runExitFrom(evidence) }),
          "Failed to settle session run.",
        );
        return updated ?? session;
      }),
    );
  }

  const target = yield* resolveDaemonTarget(session.workspaceId);
  if (target === undefined) {
    return yield* settleSession(
      session,
      "failed",
      Effect.gen(function* () {
        const updated = yield* withInternalError(
          sessions.markSessionEnded({
            id: session.id,
            status: "failed",
            errorMessage: "Workspace runtime is gone; the session did not settle cleanly.",
          }),
          "Failed to settle session.",
        );
        yield* withInternalError(
          runs.markRunFailed({
            id: session.runId,
            errorMessage: "Workspace runtime is gone; interactive session did not settle cleanly.",
          }),
          "Failed to settle session run.",
        );
        return updated ?? session;
      }),
    );
  }

  return session;
});

/** `write`, the writes that settle `session` as `status`, in a span of their own. */
const settleSession = <A, E, R>(
  session: WorkspaceSession,
  status: "exited" | "failed",
  write: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  write.pipe(
    Effect.withSpan("sealant.session.settle", {
      attributes: {
        "sealant.session_id": session.id,
        "sealant.run_id": session.runId,
        "sealant.session.status": status,
      },
    }),
  );

// ---------------------------------------------------------------------------------------------
// Wire mapping
// ---------------------------------------------------------------------------------------------

const mapSession = (session: WorkspaceSession, outputHighWater: bigint): SessionWire => ({
  sessionId: session.id,
  workspaceId: session.workspaceId,
  runId: session.runId,
  ownerUserId: session.ownerUserId,
  status: session.status,
  argv: [...session.argv],
  ...(session.argCount === null ? {} : { argCount: session.argCount }),
  ...(session.argLengths === null ? {} : { argLengths: [...session.argLengths] }),
  ...(session.cwd === null ? {} : { cwd: session.cwd }),
  cols: session.cols,
  rows: session.rows,
  mode: session.mode,
  ...(session.exitCode === null ? {} : { exitCode: session.exitCode }),
  ...(session.exitSignal === null ? {} : { exitSignal: session.exitSignal }),
  ...(session.errorMessage === null ? {} : { errorMessage: session.errorMessage }),
  ...(session.metadata === null ? {} : { metadata: session.metadata }),
  outputHighWater: outputHighWater.toString(),
  createdAt: session.createdAt.toISOString(),
  ...(session.endedAt === null ? {} : { endedAt: session.endedAt.toISOString() }),
});

const sessionWithHighWater = Effect.fnUntraced(function* (session: WorkspaceSession) {
  const query = yield* TelemetryQuery;
  const highWater = yield* withInternalError(
    query.maxSequence(session.runId),
    "Failed to read session output high-water mark.",
  );
  return mapSession(session, highWater);
});

/**
 * Starts the session's run and waits for the telemetry ingester to open its epoch, before the PTY
 * opens: the daemon telemetry protocol is live-tail (no replay), so output emitted before it
 * attaches is missing from the run's record.
 *
 * The worker starts the ingester on the `run.status` event `markRunRunning` sends, and opening the
 * epoch sends `run.recording`, so this listens from before the run is marked running and checks
 * the epoch on each `run.recording` for the run, each `resync` (events may have been missed) and,
 * in case the listen itself is down, every few seconds. A run whose recorder never attaches, or
 * whose caller goes away first, is settled failed, and no PTY is opened.
 */
const startRecordedRun = Effect.fn("sealant.session.wait_for_recorder")(function* (
  runId: string,
  sessionId: string,
) {
  const runs = yield* RunRepo;
  const sessions = yield* WorkspaceSessionRepo;
  const query = yield* TelemetryQuery;
  const bus = yield* ControlPlaneEventBus;

  const settleFailed = (errorMessage: string) =>
    Effect.all(
      [
        runs.markRunFailed({ id: runId, errorMessage }),
        sessions.markSessionEnded({ id: sessionId, status: "failed", errorMessage }),
      ],
      { discard: true },
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("could not settle a session whose recorder did not attach").pipe(
          Effect.annotateLogs({ runId, sessionId, error: error.message }),
        ),
      ),
    );

  yield* Effect.scoped(
    Effect.gen(function* () {
      const events = yield* bus.subscribe;
      // `running` is what the telemetry worker listens for — flipping it starts the recorder.
      yield* withInternalError(runs.markRunRunning({ id: runId }), "Failed to start session run.");
      const wakes = Stream.merge(
        events.pipe(
          Stream.filter(
            (event) =>
              event.type === "resync" || (event.type === "run.recording" && event.runId === runId),
          ),
        ),
        Stream.tick(RECORDER_RECHECK_EVERY),
      );
      yield* wakes.pipe(
        Stream.mapEffect(() =>
          withInternalError(query.hasEpoch(runId), "Failed to check session recording status."),
        ),
        Stream.filter(identity),
        Stream.runHead,
      );
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: RECORDER_WAIT_TIMEOUT,
      orElse: () =>
        settleFailed("Telemetry ingester never attached; is the worker running?").pipe(
          Effect.andThen(
            Effect.fail(
              new SessionBadGatewayError({
                message:
                  "The session recorder did not attach in time (is the worker running?). No PTY was opened.",
              }),
            ),
          ),
        ),
    }),
    Effect.onInterrupt(() =>
      settleFailed("The caller went away before the session's recorder attached."),
    ),
  );
});

// ---------------------------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------------------------

export const createSession = Effect.fn("sealant.session.create")(function* (input: {
  readonly payload: CreateSessionRequest;
  readonly headers: SessionAuthorizationHeaders;
  /**
   * The request came on `POST /v1/sessions/as-user`. `user` is honoured only there: on
   * `POST /v1/sessions` it is refused, so a client never learns to send it to a route an older
   * control plane would accept and ignore.
   */
  readonly asUser?: boolean;
  /** For tests; defaults to the live channel (asked only for a session as a user). */
  readonly processUserChannel?: ProcessUserChannel;
}) {
  const principal = yield* authorize({
    headers: input.headers,
    requiredScope: "workspace:exec",
    assertedOwnerUserId: input.payload.ownerUserId,
  });
  if (principal.workspaceId !== undefined && principal.workspaceId !== input.payload.workspaceId) {
    return yield* new SessionNotFoundError({
      message: `Workspace not found: ${input.payload.workspaceId}`,
    });
  }

  const workspaces = yield* WorkspaceRepo;
  const workspace = yield* withInternalError(
    workspaces.getWorkspaceById(input.payload.workspaceId),
    "Failed to load workspace.",
  );
  if (workspace === undefined || workspace.ownerUserId !== principal.ownerUserId) {
    return yield* new SessionNotFoundError({
      message: `Workspace not found: ${input.payload.workspaceId}`,
    });
  }
  const user = input.payload.user;
  if (user !== undefined && input.asUser !== true) {
    return yield* new SessionConflictError({
      message: processUserOnLegacyRoute(user, "POST /v1/sessions/as-user"),
      code: PROCESS_USER_UNSUPPORTED_CODE,
    });
  }
  if (user !== undefined) {
    const refused = processUserNameRefusal(workspace.id, user);
    if (refused !== undefined) {
      return yield* new SessionConflictError({
        message: refused,
        code: PROCESS_USER_UNSUPPORTED_CODE,
      });
    }
  }

  const resolved = yield* resolveDaemonInstance(workspace.id);
  // A session as a person: only where the executor's daemon starts one as that user, for a
  // person in Mend's range. Asked before the run exists, so a refusal leaves nothing behind.
  if (user !== undefined && resolved !== undefined) {
    const verdict = yield* checkProcessUser({
      workspaceId: workspace.id,
      instance: resolved.instance,
      target: resolved.target,
      user,
      ...(input.processUserChannel === undefined ? {} : { channel: input.processUserChannel }),
    });
    if (verdict.kind === "refused") {
      return yield* new SessionConflictError({
        message: verdict.message,
        code: PROCESS_USER_UNSUPPORTED_CODE,
      });
    }
    if (verdict.kind === "unanswered") {
      return yield* new SessionBadGatewayError({ message: verdict.message });
    }
  }
  const address = daemonAddressOf(resolved);
  if (address === undefined) {
    return yield* new SessionConflictError({
      message: "The workspace has no ready runtime to host a session.",
    });
  }

  // Default cwd: the blueprint's working directory (where the repository lives).
  const attempts = yield* WorkspaceAttemptRepo;
  const snapshot =
    workspace.latestRunId === null
      ? undefined
      : yield* withInternalError(
          attempts.getAttemptSnapshotByRunId(workspace.latestRunId),
          "Failed to load workspace blueprint snapshot.",
        );
  const blueprintWorkingDirectory = (() => {
    const spec = snapshot?.resolvedSpecPayload as
      | { runtime?: { workingDirectory?: string } }
      | undefined;
    return spec?.runtime?.workingDirectory ?? "/workspace/repo";
  })();

  const runs = yield* RunRepo;
  const sessions = yield* WorkspaceSessionRepo;

  const runId = `run_${randomUUID()}`;
  const sessionId = `sess_${randomUUID()}`;
  const argv = [...input.payload.argv];
  const cwd = input.payload.cwd ?? blueprintWorkingDirectory;
  const mode = input.payload.mode ?? "pty";
  // A pipe leader has no terminal: size is meaningless, recorded as 0×0.
  const cols = mode === "pipe" ? 0 : (input.payload.cols ?? DEFAULT_COLS);
  const rows = mode === "pipe" ? 0 : (input.payload.rows ?? DEFAULT_ROWS);
  yield* Effect.annotateCurrentSpan({
    "sealant.workspace_id": workspace.id,
    "sealant.session_id": sessionId,
    "sealant.run_id": runId,
    "sealant.session.mode": mode,
  });

  yield* withInternalError(
    runs.createRun({
      id: runId,
      workspaceId: workspace.id,
      ownerUserId: principal.ownerUserId,
      harnessId: "session",
      mode: "interactive",
      command: { executable: argv[0] ?? "", args: argv.slice(1), cwd },
      ...(input.payload.metadata === undefined ? {} : { metadata: { ...input.payload.metadata } }),
      ...(user === undefined ? {} : { processUser: user }),
    }),
    "Failed to create session run.",
  );
  yield* withInternalError(
    sessions.createSession({
      id: sessionId,
      workspaceId: workspace.id,
      runId,
      ownerUserId: principal.ownerUserId,
      argv,
      cwd,
      cols,
      rows,
      mode,
      ...(input.payload.metadata === undefined ? {} : { metadata: { ...input.payload.metadata } }),
    }),
    "Failed to create session.",
  );
  yield* startRecordedRun(runId, sessionId);

  const opened = yield* withDaemon(address, (daemon) =>
    Effect.gen(function* () {
      // A session as a user: the daemon this connection reached is asked again, whatever the
      // kept answer said, so a daemon without `exec.user` (which would ignore `user` and open
      // the session as root) is never asked to open it.
      if (user !== undefined) {
        const capabilities = yield* daemon.capabilities;
        if (!capabilities.supports.includes(PROCESS_USER_CAPABILITY)) return undefined;
      }
      return yield* daemon.openSession({
        executionId: runId,
        shell: argv[0] ?? "/bin/bash",
        args: argv.slice(1),
        cwd,
        ...(input.payload.env === undefined ? {} : { env: input.payload.env }),
        cols,
        rows,
        term: input.payload.term ?? DEFAULT_TERM,
        mode,
        ...(user === undefined ? {} : { user }),
      });
    }),
  ).pipe(
    // The run and the session exist by now. A daemon that refused to start the leader (a spawn
    // error, `E2BIG`) settles both. Any other failure (a dropped connection, a lost answer) says
    // nothing about whether the leader runs, so the daemon is asked again before anything is
    // settled: a leader it reports is the session's, and one it does not report never started.
    Effect.catch((error) => {
      const message = `Failed to open the ${mode} session: ${toErrorMessage(error, "daemon error")}`;
      const settle = Effect.all(
        [
          runs.markRunFailed({ id: runId, errorMessage: message }),
          sessions.markSessionEnded({ id: sessionId, status: "failed", errorMessage: message }),
        ],
        { discard: true },
      ).pipe(Effect.ignore, Effect.andThen(Effect.fail(new SessionBadGatewayError({ message }))));
      if (error instanceof SealantControlError) return settle;
      return findOpenedLeader(address, runId).pipe(
        Effect.flatMap((found) => {
          if (found.kind === "found") return Effect.succeed(found.leader);
          if (found.kind === "absent") return settle;
          // Neither answer: the run keeps recording and the session stays open, so a later
          // close finds the leader by its run and stops it.
          return Effect.fail(
            new SessionBadGatewayError({
              message: `${message}. Whether it started is unknown (${found.reason}); session ${sessionId} stays open, and closing it stops the program if it runs.`,
            }),
          );
        }),
      );
    }),
  );
  if (opened === undefined) {
    const message = processUserRefusalMessage(workspace.id, user ?? "", {
      reason: "sealantd-unsupported",
      detail: `its sealantd does not report ${PROCESS_USER_CAPABILITY}`,
    });
    yield* Effect.all(
      [
        runs.markRunFailed({ id: runId, errorMessage: message }),
        sessions.markSessionEnded({ id: sessionId, status: "failed", errorMessage: message }),
      ],
      { discard: true },
    ).pipe(Effect.ignore);
    return yield* new SessionConflictError({ message, code: PROCESS_USER_UNSUPPORTED_CODE });
  }

  const running = yield* withInternalError(
    sessions.markSessionRunning({
      id: sessionId,
      daemonSessionId: opened.sessionId,
      daemonProcessId: opened.processId,
    }),
    "Failed to record session start.",
  );
  if (running === null) {
    return yield* new SessionInternalServerError({
      message: "Session row vanished during creation.",
    });
  }
  return mapSession(running, 0n);
});

export const getSession = Effect.fn("sealant.session.get")(function* (input: {
  readonly sessionId: string;
  readonly headers: SessionAuthorizationHeaders;
  readonly ownerUserId: string | undefined;
}) {
  const principal = yield* authorize({
    headers: input.headers,
    requiredScope: "session:read",
    assertedOwnerUserId: input.ownerUserId,
  });
  const session = yield* requireSession(input.sessionId, principal);
  const reconciled = yield* reconcileSession(session);
  return yield* sessionWithHighWater(reconciled);
});

export const listSessions = Effect.fn("sealant.session.list")(function* (input: {
  readonly query: ListSessionsQuery;
  readonly headers: SessionAuthorizationHeaders;
}) {
  const principal = yield* authorize({
    headers: input.headers,
    requiredScope: "session:read",
    assertedOwnerUserId: input.query.ownerUserId,
  });
  const limitRaw = input.query.limit;
  const limit = limitRaw === undefined ? 50 : Number.parseInt(limitRaw, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    return yield* new SessionBadRequestError({
      message: "limit must be an integer between 1 and 200.",
    });
  }
  const sessions = yield* WorkspaceSessionRepo;
  const rows = yield* withInternalError(
    sessions.listSessions({
      ownerUserId: principal.ownerUserId,
      ...(principal.workspaceId !== undefined
        ? { workspaceId: principal.workspaceId }
        : input.query.workspaceId === undefined
          ? {}
          : { workspaceId: input.query.workspaceId }),
      ...(input.query.status === undefined ? {} : { statuses: [input.query.status] }),
      limit,
    }),
    "Failed to list sessions.",
  );
  const items = yield* Effect.forEach(rows, (row) => sessionWithHighWater(row));
  return { items } satisfies ListSessionsResponse;
});

const parseSequence = (raw: string | undefined, field: string) => {
  if (raw === undefined) {
    return Effect.succeed(undefined);
  }
  try {
    return Effect.succeed(BigInt(raw));
  } catch {
    return Effect.fail(
      new SessionBadRequestError({ message: `${field} must be a decimal integer.` }),
    );
  }
};

export const getSessionOutput = Effect.fn("sealant.session.get_output")(function* (input: {
  readonly sessionId: string;
  readonly headers: SessionAuthorizationHeaders;
  readonly query: GetSessionOutputQuery;
}) {
  const principal = yield* authorize({
    headers: input.headers,
    requiredScope: "session:read",
    assertedOwnerUserId: input.query.ownerUserId,
  });
  const session = yield* requireSession(input.sessionId, principal);
  const from = yield* parseSequence(input.query.from, "from");
  const limitRaw = input.query.limit;
  const limit = limitRaw === undefined ? 2000 : Number.parseInt(limitRaw, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) {
    return yield* new SessionBadRequestError({
      message: "limit must be an integer between 1 and 10000.",
    });
  }

  const query = yield* TelemetryQuery;
  const chunks = yield* withInternalError(
    query.scrollbackChunks(session.runId, SESSION_OUTPUT_STREAM_KINDS, {
      // Null before the daemon session opened — nothing is recorded yet, unscoped is exact.
      ...(session.daemonSessionId === null ? {} : { sessionId: session.daemonSessionId }),
      ...(from === undefined ? {} : { fromSequence: from }),
      limit,
    }),
    "Failed to read session output.",
  );

  const reconciled = yield* reconcileSession(session);
  const last = chunks[chunks.length - 1];
  const nextFrom = last === undefined ? (from ?? 0n) : last.sequence + 1n;

  return {
    sessionId: session.id,
    chunks: chunks.map((chunk) => ({
      sequence: chunk.sequence.toString(),
      dataBase64: Buffer.from(chunk.bytes).toString("base64"),
    })),
    nextFrom: nextFrom.toString(),
    status: reconciled.status,
  } satisfies SessionOutputResponse;
});

/** Shared body for the input/resize/signal verbs: authorize, load, require live, run on daemon. */
const withLiveSession = <A, E>(
  input: {
    readonly sessionId: string;
    readonly headers: SessionAuthorizationHeaders;
    readonly assertedOwnerUserId: string | undefined;
    readonly requiredScope: AccessTokenScope;
  },
  f: (
    daemon: DaemonRpc,
    session: WorkspaceSession & { daemonSessionId: string; daemonProcessId: string },
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const principal = yield* authorize({
      headers: input.headers,
      requiredScope: input.requiredScope,
      assertedOwnerUserId: input.assertedOwnerUserId,
    });
    const session = yield* requireSession(input.sessionId, principal);
    const { daemonSessionId, daemonProcessId } = session;
    if (session.status !== "running" || daemonSessionId === null || daemonProcessId === null) {
      return yield* new SessionConflictError({
        message: `Session ${session.id} is not running (status: ${session.status}).`,
      });
    }
    const address = yield* resolveDaemonAddress(session.workspaceId);
    if (address === undefined) {
      yield* reconcileSession(session).pipe(Effect.ignore);
      return yield* new SessionConflictError({
        message: "The workspace runtime is not available.",
      });
    }
    return yield* withDaemon(address, (daemon) =>
      f(daemon, { ...session, daemonSessionId, daemonProcessId }),
    ).pipe(
      Effect.catchIf(isDaemonSessionGone, () =>
        reconcileSession(session).pipe(
          Effect.ignore,
          Effect.andThen(
            new SessionConflictError({
              message: "The PTY session is no longer live on the daemon.",
            }),
          ),
        ),
      ),
      Effect.mapError((error) =>
        error instanceof SessionConflictError ||
        error instanceof SessionBadRequestError ||
        error instanceof SessionInternalServerError
          ? error
          : new SessionBadGatewayError({
              message: `Daemon request failed: ${toErrorMessage(error, "daemon error")}`,
            }),
      ),
    );
  });

export const sendSessionInput = Effect.fn("sealant.session.send_input")(function* (input: {
  readonly sessionId: string;
  readonly headers: SessionAuthorizationHeaders;
  readonly payload: SessionInputRequest;
}) {
  const data = Buffer.from(input.payload.dataBase64, "base64");
  yield* withLiveSession(
    {
      sessionId: input.sessionId,
      headers: input.headers,
      assertedOwnerUserId: input.payload.ownerUserId,
      requiredScope: "session:input",
    },
    (daemon, session) => daemon.writeSessionInput(session.daemonSessionId, new Uint8Array(data)),
  );
  return { ok: true };
});

export const resizeSession = Effect.fn("sealant.session.resize")(function* (input: {
  readonly sessionId: string;
  readonly headers: SessionAuthorizationHeaders;
  readonly payload: SessionResizeRequest;
}) {
  yield* withLiveSession(
    {
      sessionId: input.sessionId,
      headers: input.headers,
      assertedOwnerUserId: input.payload.ownerUserId,
      requiredScope: "session:input",
    },
    (daemon, session) =>
      Effect.gen(function* () {
        if (session.mode === "pipe") {
          return yield* new SessionBadRequestError({
            message: "A pipe-mode session has no terminal to resize.",
          });
        }
        yield* daemon.resizePty(session.daemonSessionId, input.payload.cols, input.payload.rows);
      }),
  );
  const sessions = yield* WorkspaceSessionRepo;
  yield* withInternalError(
    sessions.updateSessionSize({
      id: input.sessionId,
      cols: input.payload.cols,
      rows: input.payload.rows,
    }),
    "Failed to record the session size.",
  );
  return { ok: true };
});

/**
 * What a caller is told when sealantd cannot deliver the POSIX signal `posix` to a session. The
 * public API names signals by their Linux numbers; sealantd's wire enum numbers them its own way.
 */
export const undeliverableSignalMessage = (posix: number): string =>
  `Signal ${String(posix)} cannot be sent to a session. Send one of: ${describeDeliverableSignals()}.`;

/** The wire signal for a caller's POSIX signal number, or a 400 naming the ones it may send. */
const deliverableSignal = (posix: number): Effect.Effect<DaemonSignal, SessionBadRequestError> => {
  const signal = daemonSignalFromPosix(posix);
  return signal === undefined
    ? Effect.fail(new SessionBadRequestError({ message: undeliverableSignalMessage(posix) }))
    : Effect.succeed(signal);
};

export const signalSession = Effect.fn("sealant.session.signal")(function* (input: {
  readonly sessionId: string;
  readonly headers: SessionAuthorizationHeaders;
  readonly payload: SessionSignalRequest;
}) {
  const signal = yield* deliverableSignal(input.payload.signal);
  yield* withLiveSession(
    {
      sessionId: input.sessionId,
      headers: input.headers,
      assertedOwnerUserId: input.payload.ownerUserId,
      requiredScope: "session:input",
    },
    // A session's leader lives in sealantd's session registry, not its process registry.
    (daemon, session) => daemon.signalSession(DaemonSessionId(session.daemonSessionId), signal),
  );
  return { ok: true };
});

export const closeSession = Effect.fn("sealant.session.close")(function* (input: {
  readonly sessionId: string;
  readonly headers: SessionAuthorizationHeaders;
  readonly payload: CloseSessionRequest;
}) {
  const principal = yield* authorize({
    headers: input.headers,
    requiredScope: "workspace:exec",
    assertedOwnerUserId: input.payload.ownerUserId,
  });
  const session = yield* requireSession(input.sessionId, principal);
  if (session.status === "exited" || session.status === "failed") {
    return yield* sessionWithHighWater(session);
  }

  const address = yield* resolveDaemonAddress(session.workspaceId);
  // An open whose answer was lost left no daemon ids: the leader, if it runs, is found by its run
  // and recorded first, so it is stopped here and its exit is recognised below.
  let current = session;
  if (address !== undefined && current.daemonSessionId === null) {
    const found = yield* findOpenedLeader(address, current.runId);
    // The daemon cannot say whether a leader runs: nothing is settled, so the session keeps
    // recording and a later close can still find and stop it.
    if (found.kind === "unknown") {
      return yield* new SessionBadGatewayError({
        message: `Could not close session ${current.id}: whether its program runs is unknown (${found.reason}). Nothing was changed; close it again.`,
      });
    }
    if (found.kind === "found") {
      const sessions = yield* WorkspaceSessionRepo;
      const recorded = yield* withInternalError(
        sessions.markSessionRunning({
          id: current.id,
          daemonSessionId: found.leader.sessionId,
          daemonProcessId: found.leader.processId,
        }),
        "Failed to record the session's leader.",
      );
      current = recorded ?? current;
    }
  }
  if (address !== undefined && current.daemonSessionId !== null) {
    const daemonSessionId = current.daemonSessionId;
    yield* withDaemon(address, (daemon) => daemon.closeSession(daemonSessionId)).pipe(
      // Already gone daemon-side is success for a close.
      Effect.catchIf(isDaemonSessionGone, () => Effect.void),
      Effect.mapError(
        (error) =>
          new SessionBadGatewayError({
            message: `Failed to close the PTY session: ${toErrorMessage(error, "daemon error")}`,
          }),
      ),
    );
  }

  // Wait for the settle evidence to be ingested: `processExited` arriving guarantees every
  // prior output byte is durably recorded (the log is ordered), so a reader that reattaches
  // after close still sees byte-exact history.
  const deadline = (yield* Clock.currentTimeMillis) + EXIT_WAIT_TIMEOUT_MS;
  for (;;) {
    const reconciled = yield* reconcileSession(current);
    if (reconciled.status === "exited" || reconciled.status === "failed") {
      return yield* sessionWithHighWater(reconciled);
    }
    if ((yield* Clock.currentTimeMillis) > deadline) {
      // Best-effort settle: the evidence never arrived; mark the session closed anyway, with no
      // exit code, since nothing recorded one.
      const sessions = yield* WorkspaceSessionRepo;
      const runs = yield* RunRepo;
      const updated = yield* withInternalError(
        sessions.markSessionEnded({ id: current.id, status: "exited" }),
        "Failed to settle session.",
      );
      yield* withInternalError(
        runs.markRunCompleted({ id: current.runId, exitUnrecorded: true }),
        "Failed to settle session run.",
      );
      return yield* sessionWithHighWater(updated ?? current);
    }
    yield* Effect.sleep(EXIT_WAIT_INTERVAL_MS);
  }
});
