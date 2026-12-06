/** A workspace's capture: flushing it, its status, and replanning it. */
import { randomUUID } from "node:crypto";

import {
  type FlushWorkspaceCaptureRequest,
  type GetWorkspaceCaptureStatusQuery,
  type ReplanWorkspaceCaptureRequest,
  WorkspaceBadRequestError,
  WorkspaceConflictError,
  WorkspaceInternalServerError,
} from "@sealant/api-contracts";
import { encodeCaptureOwnerMap } from "@sealant/api-contracts/capture-owner-map";
import { WorkspaceRuntimeInstanceRepo, WorkspaceCaptureObservationRepo } from "@sealant/db";
import {
  captureFlushAnswer,
  captureStatusAnswer,
  CaptureObservationUnrecordedError,
  OBSERVATION_FENCE_MARGIN_MS,
  type CaptureObservationRecorder,
  storedCaptureStatus,
  type CaptureFlushRequest,
  type DaemonAddress,
  DaemonConnections,
  type DaemonRpc,
  type SealantError,
  recordedControlScope,
} from "@sealant/workspaces";
import { Effect } from "effect";

import { resolveDaemonAddress } from "../sessions/sessions.module.js";
import { requireOwnedWorkspace, withInternalError } from "./workspaces.shared.js";
import { loadRecordedSpec } from "./workspaces.validation.js";

/**
 * Flush captures (sealantd ADR-0015): a capture, then ship and register everything staged.
 * Synchronous over the daemon's control connection; the reply is the daemon's capture status.
 * The caller's `kind` (default `suspend`), `deadlineMs` and `graceMs` go to the daemon as asked.
 */
export const flushWorkspaceCapture = (input: {
  readonly workspaceId: string;
  readonly payload: FlushWorkspaceCaptureRequest;
}) =>
  withCaptureTarget(
    { workspaceId: input.workspaceId, ownerUserId: input.payload.ownerUserId, verb: "flush" },
    // A FINAL's sweep closes the connection that carried it: its answer is read again over a new
    // one (and the FINAL asked again when the daemon is not at one), never the close reported.
    // Every answer is recorded as it arrives, and when a later one is lost the last received is
    // returned (review 6 #4).
    ({ target }, runId) =>
      Effect.gen(function* () {
        const recorder = yield* apiObservationRecorder(runId);
        return yield* captureFlushAnswer(target, captureFlushRequestOf(input.payload), {
          recorder,
          roundTripTimeoutMs: API_CAPTURE_ROUND_TRIP_MS,
        });
      }),
  );

/** How long the API waits on one capture round trip; its observation fence outlives it. */
const API_CAPTURE_ROUND_TRIP_MS = 55 * 60_000;

/**
 * Every capture status sealant relays from an executor is evidence about its disk (review 5 #3,
 * decision 14), recorded against the run's executor as it arrives, before anything else is asked
 * or the answer is returned — at stop, at attestation and at every deletion it counts, whoever
 * asked. Fenced (review 6 #5): the observation is marked in flight in the drain record BEFORE the
 * request is sent, so until its answer is durably recorded nothing sealant holds of the executor
 * counts as current. A fence that cannot be opened: nothing is asked (the route fails). An answer
 * that cannot be recorded is still returned — the caller received it — and its fence stays open.
 * Each fallback is for a failed database write; a defect is not one, and fails the route.
 */
const apiObservationRecorder = (runId: string) =>
  Effect.gen(function* () {
    const drains = yield* WorkspaceCaptureObservationRepo;
    return {
      open: Effect.gen(function* () {
        const token = randomUUID();
        const opened = yield* drains.openObservation({
          runId,
          token,
          ttlMs: API_CAPTURE_ROUND_TRIP_MS + OBSERVATION_FENCE_MARGIN_MS,
        });
        if ("refused" in opened) {
          // Its removal was authorized on the evidence as it stood (decision 21): nothing
          // asked after that is admitted.
          yield* Effect.logWarning(
            `Capture observation of run ${runId} refused: its executor ${opened.refused === "deleting" ? "is being removed" : "was removed"}; nothing is asked of its daemon.`,
          );
          return undefined;
        }
        return { token };
      }).pipe(
        Effect.catch((cause) =>
          Effect.logError(
            `Capture observation of run ${runId} could not be marked in flight; nothing is asked of its daemon.`,
            cause,
          ).pipe(Effect.as(undefined)),
        ),
      ),
      record: (fence, report, atMs) =>
        drains
          .recordStatus({
            runId,
            status: storedCaptureStatus(report),
            observedAt: new Date(atMs),
            fence: fence.token,
          })
          .pipe(
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.logError(
                `Capture observation of run ${runId} could not be recorded; the answer is returned, and its observation stays unresolved: nothing sealant holds of this executor counts as current until a later one is recorded.`,
                cause,
              ).pipe(Effect.as(false)),
            ),
          ),
      close: (fence) =>
        drains
          .closeObservation({ runId, token: fence.token })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                `Capture observation of run ${runId} received nothing and could not be resolved; it stays in flight until a later observation resolves it.`,
                cause,
              ),
            ),
          ),
      end: (fence) =>
        drains
          .endObservation({ runId, token: fence.token })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                `Capture observation of run ${runId} could not be recorded, and ending it failed too; it stays in flight until it lapses and a later observation resolves it.`,
                cause,
              ),
            ),
          ),
    } satisfies CaptureObservationRecorder;
  });

/** The flush request → the daemon's: `suspend` unless the caller asked for `final`. */
const captureFlushRequestOf = (payload: FlushWorkspaceCaptureRequest): CaptureFlushRequest => ({
  kind: payload.kind ?? "suspend",
  ...(payload.deadlineMs === undefined ? {} : { deadlineMs: payload.deadlineMs }),
  ...(payload.graceMs === undefined ? {} : { graceMs: payload.graceMs }),
});

/**
 * Capture status (sealantd `capture.status`): the daemon's queue as it stands, nothing flushed.
 * Synchronous over the daemon's control connection; what a drain polls between flushes.
 */
export const getWorkspaceCaptureStatus = (input: {
  readonly workspaceId: string;
  readonly query: GetWorkspaceCaptureStatusQuery;
}) =>
  withCaptureTarget(
    { workspaceId: input.workspaceId, ownerUserId: input.query.ownerUserId, verb: "read" },
    ({ target }, runId) =>
      Effect.gen(function* () {
        const recorder = yield* apiObservationRecorder(runId);
        return yield* captureStatusAnswer(target, recorder, API_CAPTURE_ROUND_TRIP_MS);
      }),
  );

/**
 * Re-plan captures (sealantd 0.15 `capture.replan`, the claim hook): the daemon re-fetches its
 * plan with no worktree named, delta-materialises it, and captures under the answered worktree
 * and epoch from then on. Synchronous over the daemon's control connection; idempotent.
 */
export const replanWorkspaceCapture = Effect.fn("sealant.workspace.replan_capture")(
  function* (input: {
    readonly workspaceId: string;
    readonly payload: ReplanWorkspaceCaptureRequest;
  }) {
    const expected = input.payload.expectedOwnerMap;
    if (expected !== undefined) {
      yield* requireLaunchOwnerMap({
        workspaceId: input.workspaceId,
        ownerUserId: input.payload.ownerUserId,
        expected,
      });
    }
    // On record before the claim is sent: a claim whose outcome is unknown still counts, so a
    // host VM's "nothing to save" never releases an executor someone may have claimed.
    const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);
    // The claimed executor's control scope, where the claimer serves its sockets.
    let controlScope: string | null = null;
    if (workspace.latestRunId !== null) {
      const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
      yield* withInternalError(
        runtimeInstances.markCaptureClaimed({ runId: workspace.latestRunId }),
        "Failed to record the claim.",
      );
      const claimed = yield* withInternalError(
        runtimeInstances.getRuntimeInstanceByRunId(workspace.latestRunId),
        "Failed to load the workspace runtime.",
      );
      controlScope = recordedControlScope(claimed) ?? null;
    }
    const replanned = yield* withCaptureDaemon(
      { workspaceId: input.workspaceId, ownerUserId: input.payload.ownerUserId, verb: "re-plan" },
      (daemon) => daemon.captureReplan(),
    );
    return controlScope === null ? replanned : { ...replanned, controlScope };
  },
);

/**
 * A claim (re-plan) that names the owner map it needs runs only on an executor launched with
 * exactly that map, "none" included: sealantd reads its map only at boot, so a standby restores
 * under the one it booted with. Compared as the daemon receives them (`encodeCaptureOwnerMap`,
 * people in id order), from the spec the workspace last launched from. Refused before the daemon
 * is reached.
 */
const requireLaunchOwnerMap = (input: {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly expected: NonNullable<ReplanWorkspaceCaptureRequest["expectedOwnerMap"]> | null;
}) =>
  Effect.gen(function* () {
    const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.ownerUserId);
    if (workspace.latestRunId === null) {
      return yield* new WorkspaceConflictError({
        message: `Workspace ${input.workspaceId} has no launched runtime to re-plan yet; wait for it to become ready.`,
      });
    }
    const spec = yield* loadRecordedSpec(workspace.id, workspace.latestRunId);
    const source = spec.sources.workspace;
    const launched = source.kind === "capture" ? source.ownerMap : undefined;
    const want = input.expected === null ? "none" : encodeCaptureOwnerMap(input.expected);
    const have = launched === undefined ? "none" : encodeCaptureOwnerMap(launched);
    if (want !== have) {
      return yield* new WorkspaceConflictError({
        code: "owner-map-mismatch",
        message: `Workspace ${input.workspaceId} was launched with ${launched === undefined ? "no owner map" : `the owner map ${have}`}, not ${input.expected === null ? "none" : want}; its daemon reads the map only at boot, so a claim would restore under the wrong owners. Nothing was re-planned: launch an executor with the map this claim needs.`,
      });
    }
  });

/**
 * The shared gate of the synchronous capture commands: the workspace must be owned, launched,
 * capture-sourced and have a ready daemon; `use` then runs against that daemon over a pooled
 * connection, and any runtime failure surfaces as a conflict naming the verb.
 */
const withCaptureDaemon = <A, R = never>(
  input: { readonly workspaceId: string; readonly ownerUserId: string; readonly verb: string },
  use: (daemon: DaemonRpc, runId: string) => Effect.Effect<A, SealantError, R>,
) =>
  withCaptureTarget(input, (address, runId) =>
    Effect.gen(function* () {
      const connections = yield* DaemonConnections;
      return yield* connections.withSession(address, (daemon) => use(daemon, runId));
    }),
  );

/**
 * `withCaptureDaemon`, handing over the daemon's address for callers that connect themselves,
 * and the run whose executor that daemon is (its evidence is recorded against it). A flush and
 * a status read connect themselves: a FINAL's sweep closes the connection that carried it.
 */
const withCaptureTarget = <A, R>(
  input: { readonly workspaceId: string; readonly ownerUserId: string; readonly verb: string },
  use: (
    address: DaemonAddress,
    runId: string,
  ) => Effect.Effect<A, SealantError | CaptureObservationUnrecordedError, R>,
) => {
  return Effect.gen(function* () {
    const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.ownerUserId);
    if (workspace.latestRunId === null) {
      return yield* new WorkspaceConflictError({
        message: `Workspace ${input.workspaceId} has no launched runtime to ${input.verb} yet; wait for it to become ready.`,
      });
    }
    const runId = workspace.latestRunId;
    const spec = yield* loadRecordedSpec(workspace.id, runId);
    if (spec.sources.workspace.kind !== "capture") {
      return yield* new WorkspaceBadRequestError({
        message: `Workspace ${input.workspaceId} is not capture-sourced; only a capture workspace (sealantd ADR-0015) has captures to ${input.verb}.`,
      });
    }
    const address = yield* resolveDaemonAddress(workspace.id).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    if (address === undefined) {
      return yield* new WorkspaceConflictError({
        message: `Workspace ${input.workspaceId} has no ready runtime to ${input.verb}.`,
      });
    }
    return yield* use(address, runId).pipe(
      Effect.mapError((error) =>
        error instanceof CaptureObservationUnrecordedError
          ? new WorkspaceInternalServerError({
              message: `sealant could not record the ${input.verb}'s answer, so nothing was asked of the workspace runtime: ${error.message}`,
            })
          : new WorkspaceConflictError({
              message: `The workspace runtime refused the ${input.verb}: ${error.message}`,
            }),
      ),
    );
  });
};
