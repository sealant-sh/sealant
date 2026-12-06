/** A workspace's lifecycle after its create: create state, cancel, stop, recover, restart, expire, and image inspection. */

import {
  type InspectWorkspaceImageRequest,
  type InspectWorkspaceImageResponse,
  WorkspaceRuntimeRequirementUnsupportedError,
  WorkspaceBadGatewayError,
  WorkspaceBadRequestError,
  WorkspaceConflictError,
  WorkspaceInternalServerError,
  WorkspaceNotFoundError,
  WorkspaceServiceUnavailableError,
  type CancelWorkspaceCreateRequest,
  type ExpireWorkspaceRequest,
  type ExpireWorkspaceResponse,
  type RecoverWorkspaceRequest,
  type RecoverWorkspaceResponse,
  type RestartWorkspaceRequest,
  type RestartWorkspaceResponse,
  type StopWorkspaceRequest,
  type StopWorkspaceResponse,
  type WorkspaceCreateState,
} from "@sealant/api-contracts";
import {
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceCreateReservationRepo,
  WorkspaceEgressRepo,
  DatabaseTransaction,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceBuildJobStateRepo,
  WorkspaceCaptureRecoveryRepo,
} from "@sealant/db";
import { currentTraceCarrier } from "@sealant/observability";
import { boatSupport, BOAT_RUNTIME_ID, type NewWorkspace } from "@sealant/validators";
import {
  bakedImagesFromEnv,
  personLayoutCapability,
  planWorkspaceImageBuild,
  planMicrovmWorkspaceImage,
  microvmImagePlanConfigFromEnv,
  loadMicrovmContextFiles,
  processImagePlatform,
  attestationCoversObservations,
  observedCaptureFromStored,
  runtimeRestartsRetainedExecutors,
  DaemonConnections,
  resolveWorkspacePublishedImage,
  resolveWorkspacePublication,
  BoatImageInspection,
  recordedControlScope,
  linkToLaunch,
  withPinnedEgressPolicy,
} from "@sealant/workspaces";
import { Cause, Clock, Effect, Option, Result } from "effect";

import { ApiEnv } from "../../config/service.js";
import { requireBoatAccount, requireBoatConfigured } from "../../services/boat-availability.js";
import {
  WorkspaceBuildJobPublisherService,
  WorkspaceLifecyclePublisherService,
} from "../../services/control-plane-capabilities/service.js";
import { requireLiveWorkspaceRoom, spendOwnerLaunch } from "../../services/owner-budgets.js";
import { validateClientSuppliedAuthRefs } from "./client-authrefs.js";
import { currentWorkspaceRuntime } from "./current-runtime.js";
import {
  authorizeImageScope,
  hostRevocationRefusal,
  refuseUnsupportedRuntimeRequest,
} from "./workspaces.create.js";
import {
  buildJobPublishError,
  failInternal,
  mapStoredWorkspaceStatus,
  personLayoutContext,
  randomId,
  requireOwnedWorkspace,
  toErrorMessage,
  withInternalError,
} from "./workspaces.shared.js";
import {
  parseWorkspaceSpec,
  recordedDotfilesArchives,
  snapshotSpecOf,
} from "./workspaces.validation.js";
import { workspaceCreateFinished } from "./workspaces.views.js";

/**
 * Whether a completion attestation names THIS executor's launch (decision 5: a seal names the
 * immutable launch identity of the one physical executor that made it, and never transfers). When
 * the create named a launch (`launchId` on the attempt), the attestation must name the same one;
 * one that names none, or another, is ignored. When the create named none, an attestation that
 * names one cannot be matched to anything and is ignored too. Otherwise the executor match stands.
 */
export const attestationCoversLaunch = (
  attestation: { readonly launchId?: string | undefined },
  recordedLaunchId: string | null,
  executorMatch: { readonly covers: true } | { readonly covers: false; readonly reason: string },
): { readonly covers: true } | { readonly covers: false; readonly reason: string } => {
  if (!executorMatch.covers) {
    return executorMatch;
  }
  if (recordedLaunchId !== null && attestation.launchId === undefined) {
    return {
      covers: false,
      reason: `the attestation names no launch, and this executor was launched as ${recordedLaunchId}`,
    };
  }
  if (attestation.launchId !== undefined && attestation.launchId !== recordedLaunchId) {
    return {
      covers: false,
      reason:
        recordedLaunchId === null
          ? `the attestation names launch ${attestation.launchId}, and this executor's create named none`
          : `the attestation names launch ${attestation.launchId}, not this executor's launch ${recordedLaunchId}`,
    };
  }
  return { covers: true };
};

/** The state of an idempotent create, by its key (see `workspaceCreateStateSchema`). */
const workspaceCreateState = (ownerUserId: string, idempotencyKey: string) =>
  Effect.gen(function* () {
    const reservation = yield* withInternalError(
      (yield* WorkspaceCreateReservationRepo).get({ ownerUserId, idempotencyKey }),
      "Failed to read the create's idempotency key.",
    );
    if (reservation?.state === "cancelled") {
      return { idempotencyKey, state: "cancelled" as const };
    }
    const workspace = yield* withInternalError(
      (yield* WorkspaceRepo).getWorkspaceByIdempotencyKey({ ownerUserId, idempotencyKey }),
      "Failed to load the workspace by idempotency key.",
    );
    if (workspace !== undefined) {
      const finished = yield* workspaceCreateFinished(workspace);
      const runId = workspace.latestRunId;
      const attempt =
        runId === null
          ? undefined
          : yield* withInternalError(
              (yield* WorkspaceAttemptRepo).getAttemptById(runId),
              "Failed to load the workspace attempt.",
            );
      return {
        idempotencyKey,
        state: finished ? ("found" as const) : ("pending" as const),
        workspaceId: workspace.id,
        ...(finished && runId !== null ? { runId } : {}),
        ...(finished && attempt?.launchId !== null && attempt?.launchId !== undefined
          ? { launchId: attempt.launchId }
          : {}),
      };
    }
    if (reservation === undefined) {
      return { idempotencyKey, state: "none" as const };
    }
    // Pending (a create in flight, or one that died before it committed), or created whose
    // workspace is gone: nothing launches from it now either way.
    return {
      idempotencyKey,
      state: reservation.state === "pending" ? ("pending" as const) : ("none" as const),
      ...(reservation.launchId === null ? {} : { launchId: reservation.launchId }),
    };
  });

/** `GET /v1/workspaces/idempotency-keys/:idempotencyKey`: what became of an idempotent create. */
export const getWorkspaceCreate = (input: {
  readonly idempotencyKey: string;
  readonly ownerUserId: string;
}) =>
  workspaceCreateState(input.ownerUserId, input.idempotencyKey).pipe(
    Effect.map((state): WorkspaceCreateState => state),
  );

/**
 * `POST /v1/workspaces/idempotency-keys/:idempotencyKey/cancel`: make sure the create with this
 * key never commits. A pending or unknown key becomes `cancelled` for good (a delayed request
 * with it is refused); a committed one answers `found`, and the caller stops that workspace.
 */
export const cancelWorkspaceCreate = Effect.fn("sealant.workspace.cancel_create")(
  function* (input: {
    readonly idempotencyKey: string;
    readonly payload: CancelWorkspaceCreateRequest;
  }) {
    const ownerUserId = input.payload.ownerUserId;
    const idempotencyKey = input.idempotencyKey;
    // A committed create stays committed: cancelling it would refuse its own replays.
    const before = yield* workspaceCreateState(ownerUserId, idempotencyKey);
    if (before.state === "found") {
      return before satisfies WorkspaceCreateState;
    }
    const reservation = yield* withInternalError(
      (yield* WorkspaceCreateReservationRepo).cancel({ ownerUserId, idempotencyKey }),
      "Failed to cancel the create's idempotency key.",
    );
    if (reservation.state === "cancelled") {
      yield* Effect.logInfo(
        `Workspace create with idempotency key ${idempotencyKey} (owner ${ownerUserId}) cancelled; no create with it commits.`,
      );
      return { idempotencyKey, state: "cancelled" } satisfies WorkspaceCreateState;
    }
    // It committed between the read and the cancel.
    return (yield* workspaceCreateState(
      ownerUserId,
      idempotencyKey,
    )) satisfies WorkspaceCreateState;
  },
);

/**
 * Async stop (202): record the stop intent, then enqueue the teardown for the worker, which
 * removes the container via the runtime adapter and records the terminal "stopped" state.
 * Idempotent: stopping a workspace that is already stopped is a no-op 202.
 */
export const stopWorkspace = Effect.fn("sealant.workspace.stop")(function* (input: {
  readonly workspaceId: string;
  readonly payload: StopWorkspaceRequest;
}) {
  const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);
  const discard = input.payload.discardUnsaved === true;
  const attestation = input.payload.completion;

  // A discard, or a completion attestation, is accepted on a workspace whose stop was already
  // recorded: that is exactly the workspace a drain keeps because its work is not confirmed
  // saved (the stop is enqueued again so the worker reconsiders it at once).
  if (workspace.status === "stopped" && !discard && attestation === undefined) {
    const response: StopWorkspaceResponse = { workspaceId: workspace.id, status: "stopped" };
    return response;
  }

  const latestRunId = workspace.latestRunId;
  if (latestRunId === null) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has no launched runtime to stop yet.`,
    });
  }

  // Stop targets a live runtime. Before its image is built there is none: the launch's build
  // job is cancelled instead (the worker building it stops at its next progress write, and its
  // fenced success can no longer land), and the run ends `cancelled`. After a failed build
  // there is nothing to stop, and the stop answers so. Between a build that succeeded and the
  // runtime's first row there is still nothing to stop: that is refused, as the launch would
  // race a recorded stop.
  const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
  const instance = yield* withInternalError(
    runtimeInstances
      .getRuntimeInstanceByRunId(latestRunId)
      .pipe(Effect.flatMap(currentWorkspaceRuntime)),
    "Failed to load the workspace runtime.",
  );
  if (instance === undefined) {
    const jobs = yield* WorkspaceBuildJobRepo;
    const jobsWorkspaceBuildJobState = yield* WorkspaceBuildJobStateRepo;
    const latestJob = yield* withInternalError(
      jobs.getLatestJobByRunId(latestRunId),
      "Failed to load the workspace build job.",
    );
    const cancelled =
      latestJob === undefined || (latestJob.status !== "queued" && latestJob.status !== "running")
        ? null
        : yield* withInternalError(
            jobsWorkspaceBuildJobState.cancelUnbuiltJob({
              id: latestJob.id,
              errorCode: "launch-stopped",
              errorMessage:
                "The workspace was stopped before its image was built; nothing was launched.",
            }),
            "Failed to cancel the workspace build job.",
          );
    if (cancelled !== null) {
      yield* withInternalError(
        (yield* WorkspaceAttemptRepo).markAttemptCancelled({
          id: latestRunId,
          cancelReason: "stopped before its image was built",
        }),
        "Failed to record the cancelled launch.",
      );
      yield* Effect.logInfo(
        `Workspace ${workspace.id}: ${input.payload.ownerUserId} stopped run ${latestRunId} before its image was built; its build job ${cancelled.id} was cancelled and nothing launches.`,
      );
      const response: StopWorkspaceResponse = { workspaceId: workspace.id, status: "cancelled" };
      return response;
    }
    // A launch whose build failed (or was cancelled by an earlier stop) ended before any
    // runtime: nothing runs and nothing will, so the stop has nothing to do. Refusing it as
    // "still launching" left a caller retrying a stop that could never be accepted.
    if (latestJob?.status === "failed") {
      const response: StopWorkspaceResponse = {
        workspaceId: workspace.id,
        status: latestJob.errorCode === "launch-stopped" ? "cancelled" : "failed",
      };
      return response;
    }
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} is still launching; stop it once the runtime is up.`,
    });
  }

  // The control plane that owns the capture store attests a sealed FINAL of the executor:
  // recorded only when it names THIS executor and nothing sealant observed from it contradicts it
  // (an older epoch, a later capture, or a report that its work is not saved made after the
  // seal: received evidence beats stored evidence), and then it lets that executor's disk go
  // once it has ended.
  let completion: StopWorkspaceResponse["completion"];
  if (attestation !== undefined) {
    const drains = yield* WorkspaceCaptureDrainRepo;
    const existing = yield* withInternalError(
      drains.getByRunId(latestRunId),
      "Failed to load workspace capture drain.",
    );
    const attempt = yield* withInternalError(
      (yield* WorkspaceAttemptRepo).getAttemptById(latestRunId),
      "Failed to load the workspace attempt.",
    );
    const sealedAtMs =
      attestation.sealedAt === undefined ? undefined : Date.parse(attestation.sealedAt);
    const covers =
      sealedAtMs !== undefined && Number.isNaN(sealedAtMs)
        ? {
            covers: false as const,
            reason: `the attestation's seal time (${attestation.sealedAt ?? ""}) is not a time`,
          }
        : attestationCoversLaunch(
            attestation,
            attempt?.launchId ?? null,
            // The seal must cover every unsaved answer on record no later one covers, not
            // only the latest (review 9 #4).
            attestationCoversObservations(
              {
                executorId: attestation.executorId,
                epoch: attestation.epoch,
                captureN: attestation.captureN,
                sealedAtMs,
                origin: attestation.origin,
              },
              {
                runId: latestRunId,
                resourceId: instance.resourceId,
                reference: instance.reference,
              },
              observedCaptureFromStored(existing?.lastStatus, existing?.lastStatusAt?.getTime()),
              (existing?.unsavedStatuses ?? []).map((member) =>
                observedCaptureFromStored(member.status, undefined),
              ),
            ),
          );
    if (covers.covers) {
      yield* withInternalError(
        drains.attestCompletion({
          runId: latestRunId,
          executorId: attestation.executorId,
          epoch: attestation.epoch,
          captureN: attestation.captureN,
          attestedBy: input.payload.ownerUserId,
          ...(attestation.launchId === undefined ? {} : { launchId: attestation.launchId }),
          ...(sealedAtMs === undefined ? {} : { sealedAt: new Date(sealedAtMs) }),
          ...(attestation.origin === undefined ? {} : { origin: { ...attestation.origin } }),
        }),
        "Failed to record the completion attestation.",
      );
      completion = { outcome: "accepted" };
      yield* Effect.logInfo(
        `Workspace ${workspace.id}: ${input.payload.ownerUserId} attested a sealed final capture of run ${latestRunId}'s executor ${attestation.executorId} (epoch ${String(attestation.epoch)}, capture ${String(attestation.captureN)}); recorded.`,
      );
    } else {
      completion = { outcome: "ignored", detail: covers.reason };
      yield* Effect.logWarning(
        `Workspace ${workspace.id}: a completion attestation for run ${latestRunId} was ignored: ${covers.reason}. The executor is kept until its work is confirmed saved.`,
      );
    }
  }

  if (discard) {
    // The audit, and the durable intent every stop path honours (the lifecycle stop, and the
    // reaper that re-drives a lost one): the owner asked to discard this runtime's unsaved
    // captures. This is the request; the worker records the termination once it happened.
    const drains = yield* WorkspaceCaptureDrainRepo;
    yield* withInternalError(
      drains.requestDiscard({ runId: latestRunId, requestedBy: input.payload.ownerUserId }),
      "Failed to record the discard of the workspace's unsaved captures.",
    );
    yield* Effect.logWarning(
      `Workspace ${workspace.id}: owner ${input.payload.ownerUserId} requested that the unsaved captures of run ${latestRunId} be discarded (discard requested); the stop is enqueued, and the worker ends the runtime without a drain.`,
    );
  }

  // Durable stop intent BEFORE the enqueue: the stored "stopped" status is the reaper's
  // convergence anchor. If the queue message is lost or dead-letters, the expiry reaper sees a
  // live container on a stopped workspace and re-drives the teardown — the container can never
  // outlive an acknowledged stop.
  const workspaces = yield* WorkspaceRepo;
  yield* withInternalError(
    workspaces.setWorkspaceStatus({ id: workspace.id, status: "stopped" }),
    "Failed to record the workspace stop.",
  );
  // Nothing short is asked of a stopping executor: its idle pooled connections close now.
  yield* (yield* DaemonConnections).evict(latestRunId);

  const publisher = yield* WorkspaceLifecyclePublisherService;
  const requestTrace = yield* currentTraceCarrier;
  yield* publisher
    .publishStopRequested({
      workspaceId: workspace.id,
      runId: latestRunId,
      stopReason: "user",
      trace: requestTrace,
    })
    .pipe(
      Effect.mapError(
        (error) =>
          // The intent is already recorded, so even on 502 the reaper converges the container;
          // the error still surfaces because the broker being down is worth knowing about.
          new WorkspaceBadGatewayError({
            message: toErrorMessage(error, "Failed to enqueue the workspace stop."),
          }),
      ),
    );

  const response: StopWorkspaceResponse = {
    workspaceId: workspace.id,
    status: mapStoredWorkspaceStatus(workspace.status),
    ...(completion === undefined ? {} : { completion }),
  };
  return response;
});

/**
 * Async recover (202): make a recovery attempt of the workspace's RETAINED executor due now (its
 * disk holds work not confirmed saved). The worker restarts it on its own disk where the runtime
 * can (Docker), drains it with a FINAL flush and only then removes it; elsewhere it reports what
 * can be done. Nothing retained for the current run = `not-retained`, nothing done.
 */
export const recoverWorkspace = Effect.fn("sealant.workspace.recover")(function* (input: {
  readonly workspaceId: string;
  readonly payload: RecoverWorkspaceRequest;
}) {
  const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);
  const latestRunId = workspace.latestRunId;
  if (latestRunId === null) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has never launched a runtime.`,
    });
  }
  const drains = yield* WorkspaceCaptureRecoveryRepo;
  const row = yield* withInternalError(
    drains.requestRecovery(latestRunId),
    "Failed to request the recovery of the workspace's retained executor.",
  );
  if (row === undefined) {
    const response: RecoverWorkspaceResponse = {
      workspaceId: workspace.id,
      state: "not-retained",
    };
    return response;
  }
  const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
  const instance = yield* withInternalError(
    runtimeInstances
      .getRuntimeInstanceByRunId(latestRunId)
      .pipe(Effect.flatMap(currentWorkspaceRuntime)),
    "Failed to load the workspace runtime.",
  );
  // The recovery acts on an executor another trace launched: link to that launch.
  yield* linkToLaunch(instance);
  const recoverable = runtimeRestartsRetainedExecutors(instance?.adapter);
  // Recorded, or read off the endpoint of an executor launched before it was recorded.
  const controlScope = recordedControlScope(instance);
  yield* Effect.logWarning(
    `Workspace ${workspace.id}: ${input.payload.ownerUserId} asked to recover run ${latestRunId}'s retained executor (${instance?.adapter ?? "unknown runtime"}); a recovery attempt is due now${recoverable ? "" : " (this runtime cannot restart it; it is reported and kept)"}.`,
  );
  const response: RecoverWorkspaceResponse = {
    workspaceId: workspace.id,
    state: "requested",
    recoverable,
    // A recovery boot dials only capture.sock in it.
    ...(controlScope === undefined ? {} : { controlScope }),
  };
  return response;
});

/**
 * Async restart (202): stop the current runtime (if any) and drive a fresh launch from the same
 * resolved spec — a new attempt, a new container, no filesystem carry-over. The stop is enqueued
 * FIRST so a failure leaves the workspace untouched; a failure after it leaves the workspace
 * stopped (honest state, retryable), never two live containers.
 */
export const restartWorkspace = Effect.fn("sealant.workspace.restart")(function* (input: {
  readonly workspaceId: string;
  readonly payload: RestartWorkspaceRequest;
}) {
  const env = yield* ApiEnv;
  const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);

  if (workspace.latestRunId === null) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has never launched; there is no recorded spec to relaunch from.`,
    });
  }
  const previousRunId = workspace.latestRunId;

  const workspaces = yield* WorkspaceRepo;
  const workspaceAttempts = yield* WorkspaceAttemptRepo;
  const workspaceBuildJobs = yield* WorkspaceBuildJobRepo;
  const workspaceBuildJobsWorkspaceBuildJobState = yield* WorkspaceBuildJobStateRepo;

  const previousAttempt = yield* withInternalError(
    workspaceAttempts.getAttemptById(previousRunId),
    "Failed to load the latest workspace attempt.",
  );
  if (previousAttempt?.status === "queued" || previousAttempt?.status === "running") {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} is mid-launch; wait for the current attempt to finish before restarting.`,
    });
  }

  const previousJob = yield* withInternalError(
    workspaceBuildJobs.getLatestJobByRunId(previousRunId),
    "Failed to load the latest workspace build job.",
  );
  const snapshot = yield* withInternalError(
    workspaceAttempts.getAttemptSnapshotByRunId(previousRunId),
    "Failed to load the workspace attempt snapshot.",
  );

  const specPayload =
    snapshot?.resolvedSpecPayload ?? snapshot?.userSpecPayload ?? previousJob?.requestPayload;
  if (previousJob === undefined || specPayload === undefined) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has no recorded spec to relaunch from.`,
    });
  }
  const recordedSpec = yield* parseWorkspaceSpec(specPayload);
  const previousScope = previousJob.imageScope;
  const imageScope = yield* authorizeImageScope({
    ownerUserId: input.payload.ownerUserId,
    ...(previousScope?.kind === "resource-domain" ? { imageScopeId: previousScope.domainId } : {}),
  });
  if (previousScope?.kind === "owner" && previousScope.ownerUserId !== input.payload.ownerUserId)
    return yield* new WorkspaceNotFoundError({ message: "Image scope not found." });
  const runtimeFamily =
    recordedSpec.target.runtime.family === "auto"
      ? env.DEFAULT_RUNTIME_ADAPTER
      : recordedSpec.target.runtime.family;
  // The worker launches the recorded spec under the workspace's pinned policy ("Apply updated
  // policy" replaces it), so that effective spec is what the runtime table judges. Stored host
  // revocations need a proxy as well: only a proxy refuses a host. All before a launch is spent
  // or the old executor is stopped.
  const egress = yield* WorkspaceEgressRepo;
  const pinnedPolicy = yield* withInternalError(
    egress.getPolicy(workspace.id),
    "Failed to load the workspace's network policy.",
  );
  const launchedSpec = yield* withPinnedEgressPolicy(recordedSpec, pinnedPolicy).pipe(
    Effect.mapError(
      (error) =>
        new WorkspaceInternalServerError({
          message: toErrorMessage(error, "The workspace's stored network policy does not parse."),
        }),
    ),
  );
  yield* refuseUnsupportedRuntimeRequest(runtimeFamily, launchedSpec);
  const tombstones = yield* withInternalError(
    egress.tombstones(workspace.id),
    "Failed to load the workspace's revocations.",
  );
  const hostRefusal =
    tombstones.revokedHosts.length > 0
      ? hostRevocationRefusal(runtimeFamily, launchedSpec)
      : undefined;
  if (hostRefusal !== undefined) {
    return yield* new WorkspaceRuntimeRequirementUnsupportedError({
      message: `Workspace ${input.workspaceId} holds revoked hosts (${tombstones.revokedHosts.join(", ")}). ${hostRefusal}`,
      code: "runtime-requirement-unsupported",
    });
  }
  if (runtimeFamily === BOAT_RUNTIME_ID) yield* requireBoatConfigured;
  // A restart runs in the account the workspace was created in: one removed since is refused.
  yield* requireBoatAccount(recordedSpec, runtimeFamily);

  // The snapshot never carries the dotfiles archive payloads (`snapshotSpecOf`); the previous
  // build job does. Relaunch with them, so the restarted workspace applies the same dotfiles
  // and its image plan keeps the managers they need (tar, chezmoi, stow).
  const dotfilesArchives =
    recordedSpec.runtime.dotfilesArchives.length > 0
      ? recordedSpec.runtime.dotfilesArchives
      : yield* recordedDotfilesArchives(workspace.id, previousJob.requestPayload);
  const spec: NewWorkspace = {
    ...recordedSpec,
    runtime: { ...recordedSpec.runtime, dotfilesArchives },
  };
  // A relaunch mints credentials again from the recorded spec, so the recorded spec is checked
  // like a submitted one. A spec stored before refs were bound to their URL (CORE-05) may name a
  // destination the ref was never issued for; it is refused here, not relaunched.
  yield* validateClientSuppliedAuthRefs({ ownerUserId: input.payload.ownerUserId, spec }).pipe(
    Effect.catchTags({
      WorkspaceForbiddenError: (error) =>
        Effect.fail(
          new WorkspaceConflictError({
            message: `Workspace ${input.workspaceId} cannot be restarted from its recorded spec: ${error.message}`,
          }),
        ),
    }),
  );
  if (spec.sources.workspace.kind === "capture") {
    // The session credential was sealed for the launch and cleared once it settled; a relaunch
    // would boot with no channel credential. Replacement is a new workspace with a fresh token.
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} is capture-sourced and cannot be restarted in place: its session credential is not retained. Create a replacement workspace with a fresh captureToken.`,
    });
  }

  // Budgets last among the refusals, as in create. A restart brings a settled workspace back to life: it needs room and spends a launch.
  if (
    workspace.status !== "queued" &&
    workspace.status !== "running" &&
    workspace.status !== "ready"
  ) {
    yield* requireLiveWorkspaceRoom(input.payload.ownerUserId);
  }
  yield* spendOwnerLaunch(input.payload.ownerUserId);

  // The restart replaces an executor another trace launched: link to that launch.
  const previousInstance = yield* (yield* WorkspaceRuntimeInstanceRepo)
    .getRuntimeInstanceByRunId(previousRunId)
    .pipe(Effect.orElseSucceed(() => undefined));
  yield* linkToLaunch(previousInstance);

  // Stop the old runtime first (idempotent in the worker even if it already stopped/failed).
  const lifecyclePublisher = yield* WorkspaceLifecyclePublisherService;
  const requestTrace = yield* currentTraceCarrier;
  yield* lifecyclePublisher
    .publishStopRequested({
      workspaceId: workspace.id,
      runId: previousRunId,
      stopReason: "user",
      trace: requestTrace,
    })
    .pipe(
      Effect.mapError(
        (error) =>
          new WorkspaceBadGatewayError({
            message: toErrorMessage(error, "Failed to enqueue the workspace stop for restart."),
          }),
      ),
    );

  const runId = yield* randomId;
  const jobId = yield* randomId;
  // A fresh tag per rebuild: re-pushing the previous tag would make the prior attempt's recorded
  // `publishedReference` resolve to a different digest than its recorded `publishedDigest`,
  // quietly corrupting that run's audit trail. Restarts of restarts replace the suffix instead
  // of compounding it.
  const restartTag = `${previousJob.tag.replace(/-r-[0-9a-f]{8}$/, "")}-r-${runId.slice(0, 8)}`;
  // Restart resets the TTL clock like a fresh create (otherwise restarting an EXPIRED workspace
  // hands the reaper a runtime that is already past its expiry and it dies on the next tick).
  const ttlSeconds = env.SEALANT_WORKSPACE_DEFAULT_TTL_SECONDS;
  const restartedAt = yield* Clock.currentTimeMillis;
  const expiresAt = ttlSeconds === undefined ? null : new Date(restartedAt + ttlSeconds * 1000);

  const persistenceResult = yield* Effect.result(
    Effect.gen(function* () {
      const attempt = yield* workspaceAttempts.createQueuedAttempt({
        id: runId,
        ownerUserId: workspace.ownerUserId,
        ...(workspace.repositoryId === null ? {} : { repositoryId: workspace.repositoryId }),
        triggerType: "api",
        requestedByUserId: input.payload.ownerUserId,
      });

      yield* workspaces.linkWorkspaceAttempt({
        workspaceId: workspace.id,
        attemptId: attempt.id,
        relation: "rebuild",
      });

      yield* workspaceAttempts.setAttemptSnapshot({
        runId: attempt.id,
        specPayload: snapshotSpecOf(spec),
      });

      yield* workspaceBuildJobs.insertQueuedJob({
        id: jobId,
        runId: attempt.id,
        registryId: previousJob.registryId,
        imageScope,
        repository: previousJob.repository,
        tag: restartTag,
        requestPayload: spec,
      });

      yield* workspaces.setWorkspaceExpiry({ id: workspace.id, expiresAt });
      yield* workspaces.setWorkspaceStatus({ id: workspace.id, status: "queued" });
    }),
  );

  if (Result.isFailure(persistenceResult)) {
    return yield* failInternal("Failed to record the restart.", persistenceResult.failure);
  }

  const workspaceBuildJobPublisher = yield* WorkspaceBuildJobPublisherService;
  // The restart's stop half (above) and its new build share this request's trace.
  const buildTrace = yield* currentTraceCarrier;
  const transaction = yield* DatabaseTransaction;
  yield* workspaceBuildJobPublisher.publishRequested({ jobId, trace: buildTrace }).pipe(
    Effect.mapError((cause) => buildJobPublishError(cause)),
    // Whatever ends the publish without it, a failure, a defect or an interruption, marks the
    // restart failed, so the workspace is not left `queued` for a job no queue holds.
    Effect.onError((cause) =>
      // The job, its attempt and the workspace fail together or not at all: one
      // transaction, its writes in order on its one connection.
      transaction
        .run(
          Effect.all([
            workspaceBuildJobsWorkspaceBuildJobState.markJobFailed({
              id: jobId,
              errorCode: "queue_publish_failed",
              errorMessage: toErrorMessage(
                Cause.squash(cause),
                "Failed to enqueue workspace build job.",
              ),
            }),
            workspaceAttempts.markAttemptFailed({ id: runId }),
            workspaces.setWorkspaceStatus({
              id: workspace.id,
              status: "failed",
              ifLatestRunId: runId,
              ifStatusIn: ["queued"],
            }),
          ]),
        )
        .pipe(
          Effect.catch((failure) =>
            Effect.logWarning(
              `Workspace ${workspace.id} rollback writes failed after restart publish failure; state may be inconsistent.`,
              Cause.fail(failure),
            ),
          ),
        ),
    ),
    Effect.catch(() =>
      Effect.fail(
        new WorkspaceBadGatewayError({
          message: `Workspace ${workspace.id} restart was recorded but could not be queued.`,
        }),
      ),
    ),
  );

  const response: RestartWorkspaceResponse = {
    workspaceId: workspace.id,
    runId,
    status: "queued",
  };
  return response;
});

/** Synchronous: set (ttlSeconds from now), clear (null), or trigger (omitted = now) the TTL. */
export const expireWorkspace = Effect.fn("sealant.workspace.expire")(function* (input: {
  readonly workspaceId: string;
  readonly payload: ExpireWorkspaceRequest;
}) {
  const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);

  const ttlSeconds = input.payload.ttlSeconds;
  const now = yield* Clock.currentTimeMillis;
  const expiresAt =
    ttlSeconds === null ? null : new Date(ttlSeconds === undefined ? now : now + ttlSeconds * 1000);

  const workspaces = yield* WorkspaceRepo;
  yield* withInternalError(
    workspaces.setWorkspaceExpiry({ id: workspace.id, expiresAt }),
    "Failed to set the workspace expiry.",
  );

  const response: ExpireWorkspaceResponse = {
    workspaceId: workspace.id,
    expiresAt: expiresAt === null ? null : expiresAt.toISOString(),
  };
  return response;
});

/**
 * What a create would build, read before the create (Mend ADR 0016): the spec is planned exactly as
 * the build plans it, and the latest image published for that plan answers with its per-person
 * capability. The image's names are answered only to the owner who built it. The platform is the
 * worker's: its Docker daemon's, which is this machine's where they share a host, or what
 * SEALANT_WORKSPACE_IMAGE_PLATFORM pins for both.
 */
export const inspectWorkspaceImage = Effect.fn("sealant.workspace.inspect_image")(
  function* (input: { readonly payload: InspectWorkspaceImageRequest }) {
    const env = yield* ApiEnv;
    const body = input.payload;
    if (body.registryId !== env.REGISTRY_NAME) {
      return yield* new WorkspaceNotFoundError({ message: `Unknown registry: ${body.registryId}` });
    }
    const spec = yield* parseWorkspaceSpec(body.spec);
    const family =
      spec.target.runtime.family === "auto"
        ? env.DEFAULT_RUNTIME_ADAPTER
        : spec.target.runtime.family;
    const scope = yield* authorizeImageScope(body);
    const planned = yield* family === BOAT_RUNTIME_ID
      ? Effect.gen(function* () {
          const support = boatSupport(spec);
          if (!support.supported)
            return yield* new WorkspaceRuntimeRequirementUnsupportedError({
              message: support.message,
              code: support.reason,
            });
          const inspector = yield* Effect.serviceOption(BoatImageInspection);
          if (Option.isNone(inspector))
            return yield* new WorkspaceServiceUnavailableError({
              message: "Boat image inspection is not available on this deployment.",
            });
          return yield* inspector.value
            .plan(spec)
            .pipe(
              Effect.mapError((error) => new WorkspaceBadRequestError({ message: error.message })),
            );
        })
      : family === "microvm"
        ? Effect.tryPromise({
            try: async () => {
              const config = microvmImagePlanConfigFromEnv(env);
              const context = await loadMicrovmContextFiles();
              return planMicrovmWorkspaceImage(spec, {
                agentPort: config.agentPort,
                memoryMiB: config.memoryMiB,
                contextDigest: context.digest,
                images: bakedImagesFromEnv(env),
              });
            },
            catch: () =>
              new WorkspaceServiceUnavailableError({
                message: "MicroVM image planning is not available on this deployment.",
              }),
          })
        : Effect.try({
            try: () =>
              planWorkspaceImageBuild({
                blueprint: spec,
                platform: env.SEALANT_WORKSPACE_IMAGE_PLATFORM ?? processImagePlatform(),
                images: bakedImagesFromEnv(env),
              }),
            catch: (error) =>
              new WorkspaceBadRequestError({
                message: `The spec does not plan an image: ${error instanceof Error ? error.message : "unknown error"}`,
              }),
          });
    const job = yield* withInternalError(
      (yield* WorkspaceBuildJobRepo).getLatestSucceededJobByPlanHash({
        registryId: body.registryId,
        planHash: planned.planHash,
        ...(family === BOAT_RUNTIME_ID ? { imageScope: scope } : {}),
      }),
      "Failed to look up the image for the plan.",
    );
    const attempt =
      job?.runId === null || job?.runId === undefined
        ? undefined
        : yield* withInternalError(
            (yield* WorkspaceAttemptRepo).getAttemptById(job.runId),
            "Failed to load the build's launch.",
          );
    const context = personLayoutContext(env);
    const visible = family === BOAT_RUNTIME_ID || attempt?.ownerUserId === body.ownerUserId;
    const image = visible ? resolveWorkspacePublishedImage(job, context) : undefined;
    const publication = visible ? resolveWorkspacePublication(job) : undefined;
    return {
      planHash: planned.planHash,
      ...(publication === undefined ? {} : { publication }),
      ...(image === undefined || attempt?.ownerUserId !== body.ownerUserId
        ? {}
        : { publishedImage: image }),
      personLayout:
        image?.personLayout ??
        personLayoutCapability(
          visible ? job?.resultPayload?.metadata?.imageProbe : undefined,
          context,
        ),
    } satisfies InspectWorkspaceImageResponse;
  },
);
