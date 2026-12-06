/**
 * Creating a workspace from the facade's `CreateOptions`, and stopping one with `StopOptions`, as
 * Effects over `SealantApiClient` and `SealantEvents`. Each call acts for `ActingOwner` (else the
 * configured owner) and keeps the caller's `RequestPriority`, so one layer serves every user. The
 * Promise facade's `workspace.stop()` runs the same stop.
 */
import type { CreateWorkspaceResponse, StopWorkspaceRequest } from "@sealant/api-contracts";
import { Effect, Predicate } from "effect";

import { SealantError } from "../errors.js";
import { buildCreateWorkspaceRequest } from "../internal/blueprint.js";
import { toCaptureDrain, toCaptureOrigin, toCaptureStatus } from "../internal/capture.js";
import { toFeatures } from "../internal/features.js";
import { sshUserUnsupported } from "../internal/process-user.js";
import { STOP_TIMEOUT_MS } from "../internal/workspace-phase.js";
import type { CreateOptions, WorkspaceStopOptions, WorkspaceStopResult } from "../types.js";
import type { SealantApiClient } from "./api-client/service.js";
import { SealantConfig } from "./config/service.js";
import { currentOwner } from "./context.js";
import type { EndpointError } from "./endpoint.js";
import { transported } from "./errors.js";
import { SealantEvents } from "./events/service.js";
import {
  createWorkspaceOp,
  getIndexOp,
  getWorkspaceCaptureStatusOp,
  stopWorkspaceOp,
} from "./operations.js";
import type { WorkspaceReadError } from "./workspaces/service.js";
import { awaitStopped } from "./workspaces/wait.js";

/**
 * `CreateOptions` without the facade's wait: a create here answers once the control plane took
 * it, and `Workspaces.waitReady` (with its own bounds) waits for the workspace.
 */
export type CreateWorkspaceOptions = Omit<
  CreateOptions,
  "wait" | "onEvent" | "readyTimeoutMs" | "imageBuildTimeoutMs"
>;

/** Fails, before anything is sent, unless the control plane says it takes a workspace's SSH user. */
const requireSshUser: Effect.Effect<void, SealantError, SealantApiClient> = getIndexOp().pipe(
  Effect.map((index) => toFeatures(index).workspaceSshUser),
  Effect.orElseSucceed(() => false),
  Effect.flatMap((supported) => (supported ? Effect.void : Effect.fail(sshUserUnsupported()))),
);

/**
 * Asks the control plane to create the workspace `options` describe, and answers with what it
 * took: the workspace's id and name, its launch, and whether the create replayed an earlier one
 * with the same `idempotencyKey`. It does not wait for the workspace; `Workspaces.waitReady` does.
 * A caller that gives up on the launch stops it (`stopWorkspace`). Options the SDK refuses fail
 * with `SealantError` (`invalid_create_options`) before anything is sent.
 */
export const createWorkspace: (
  options: CreateWorkspaceOptions,
) => Effect.Effect<
  CreateWorkspaceResponse,
  EndpointError<"workspaces", "createWorkspace"> | SealantError,
  SealantApiClient | SealantConfig
> = Effect.fn("sealant.sdk.create_workspace")(function* (options: CreateWorkspaceOptions) {
  if (options.sshAsOwner === true) yield* requireSshUser;
  const config = yield* SealantConfig;
  const ownerUserId = yield* currentOwner;
  const { payload } = yield* Effect.try({
    try: () =>
      buildCreateWorkspaceRequest(options, {
        hostLocal: { ownerUserId, registryId: config.registryId },
      }),
    catch: (error) =>
      error instanceof SealantError
        ? error
        : new SealantError("workspaces.create could not read its options.", {
            code: "invalid_create_options",
            cause: error,
          }),
  });
  // The key also goes in the header, which makes the create safe to retry across a reset.
  return yield* createWorkspaceOp(payload, payload.idempotencyKey).pipe(
    transported("Workspaces.create"),
  );
});

const stopRequestOf = (
  ownerUserId: string,
  options: WorkspaceStopOptions | undefined,
): StopWorkspaceRequest => ({
  ownerUserId,
  ...(options?.discardUnsaved === true ? { discardUnsaved: true } : {}),
  ...(options?.completion === undefined
    ? {}
    : {
        completion: {
          captureN: options.completion.captureN,
          epoch: options.completion.epoch,
          executorId: options.completion.executorId,
          ...(options.completion.launchId === undefined
            ? {}
            : { launchId: options.completion.launchId }),
          ...(options.completion.sealedAt === undefined
            ? {}
            : { sealedAt: options.completion.sealedAt }),
          ...(options.completion.origin === undefined
            ? {}
            : { origin: toCaptureOrigin(options.completion.origin) }),
        },
      }),
});

/**
 * Stops the workspace and waits for its runtime to go. The control plane takes the stop, and the
 * worker tears the runtime down, after draining a capture-sourced workspace's unsaved captures,
 * which can take minutes. Answers `stopped` once the workspace reports it; `kept` when its executor
 * ended and is kept for recovery; past the wait, what the control plane last observed of the drain
 * (`draining`, `kept`), else `requested`. A capture queue that answers is not an observation of a
 * drain, so it never decides the state.
 */
export const stopWorkspace: (
  workspaceId: string,
  options?: WorkspaceStopOptions,
) => Effect.Effect<
  WorkspaceStopResult,
  EndpointError<"workspaces", "stopWorkspace"> | WorkspaceReadError | SealantError,
  SealantApiClient | SealantEvents | SealantConfig
> = Effect.fn("sealant.sdk.stop_workspace")(function* (
  workspaceId: string,
  options?: WorkspaceStopOptions,
) {
  const ownerUserId = yield* currentOwner;
  const events = yield* SealantEvents;
  const accepted = yield* stopWorkspaceOp(workspaceId, stopRequestOf(ownerUserId, options)).pipe(
    transported("Workspaces.stop"),
  );
  const completion =
    accepted.completion === undefined
      ? {}
      : {
          completion: {
            outcome: accepted.completion.outcome,
            ...(accepted.completion.detail === undefined
              ? {}
              : { detail: accepted.completion.detail }),
          },
        };

  const wakeups = yield* events.watch({ ownerUserId, workspaceId });
  const observed = yield* awaitStopped(wakeups, {
    workspaceId,
    ownerUserId,
    timeoutMs: STOP_TIMEOUT_MS,
    // Kept for recovery: only a discard or an accepted completion would remove it.
    kept: (details) =>
      details.status === "retained" &&
      options?.discardUnsaved !== true &&
      accepted.completion?.outcome !== "accepted" &&
      details.captureDrain !== undefined,
  }).pipe(
    transported("Workspaces.stop"),
    Effect.mapError((error) =>
      Predicate.isTagged(error, "BudgetExceededError")
        ? new SealantError(
            `A stop for workspace ${workspaceId} was accepted, but a follow-up request reached its budget. Read the workspace again to observe its status.`,
            { code: "workspace_stop_observation_refused", cause: error },
          )
        : error,
    ),
  );
  // `cancelled`: a stop before the image was built cancelled the launch; `failed` with no
  // runtime: the build failed. Either way no runtime ever ran.
  if (observed.kind === "stopped") {
    return { state: "stopped", ...completion } satisfies WorkspaceStopResult;
  }
  const { details } = observed;
  const capture = yield* getWorkspaceCaptureStatusOp(workspaceId, { ownerUserId }).pipe(
    Effect.map(toCaptureStatus),
    Effect.orElseSucceed(() => undefined),
  );
  const extras = { ...(capture === undefined ? {} : { capture }), ...completion };
  if (observed.kind === "kept" && details.captureDrain !== undefined) {
    // The executor ended and is kept for recovery; there is nothing left to wait for.
    return {
      state: "kept",
      drain: toCaptureDrain(details.captureDrain),
      ...extras,
    } satisfies WorkspaceStopResult;
  }
  const drain =
    details.captureDrain === undefined ? undefined : toCaptureDrain(details.captureDrain);
  if (drain !== undefined && (drain.state === "draining" || drain.state === "kept")) {
    return { state: drain.state, drain, ...extras } satisfies WorkspaceStopResult;
  }
  return {
    state: "requested",
    ...(drain === undefined ? {} : { drain }),
    ...extras,
  } satisfies WorkspaceStopResult;
}, Effect.scoped);
