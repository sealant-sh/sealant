/**
 * The capture queue and its drain as the SDK reads them: wire → public mappings shared by the
 * Promise facade and the Effect API.
 */
import type {
  CaptureClassSnaps as WireCaptureClassSnaps,
  CaptureExecutorOrigin,
  WorkspaceCaptureDrain as WireWorkspaceCaptureDrain,
  WorkspaceCaptureStatus as WireWorkspaceCaptureStatus,
} from "@sealant/api-contracts";

import type {
  WorkspaceCaptureClassSnaps,
  WorkspaceCaptureDrain,
  WorkspaceCaptureOrigin,
  WorkspaceCaptureStatus,
} from "../types.js";

/** Wire → public snaps of one capture class. */
export const toClassSnaps = (snaps: WireCaptureClassSnaps): WorkspaceCaptureClassSnaps => ({
  class: snaps.class,
  snapsFailed: snaps.snapsFailed,
  ...(snaps.lastSnapError === undefined ? {} : { lastSnapError: snaps.lastSnapError }),
  ...(snaps.snapFailingSinceUnixMs === undefined
    ? {}
    : { snapFailingSinceUnixMs: snaps.snapFailingSinceUnixMs }),
});

/**
 * Wire → public capture status; `refused` is empty from a control plane that predates it, and
 * every other field the control plane does not send stays absent.
 */
export const toCaptureStatus = (status: WireWorkspaceCaptureStatus): WorkspaceCaptureStatus => ({
  epoch: status.epoch,
  worktreeId: status.worktreeId,
  ...(status.headN === undefined ? {} : { headN: status.headN }),
  pending: status.pending,
  stagedBytes: status.stagedBytes,
  uploadedObjects: status.uploadedObjects,
  uploadedBytes: status.uploadedBytes,
  registered: status.registered,
  fenced: status.fenced,
  paused: status.paused,
  ...(status.lastSnapUnixMs === undefined ? {} : { lastSnapUnixMs: status.lastSnapUnixMs }),
  refused: status.refused ?? [],
  ...(status.pendingBytes === undefined ? {} : { pendingBytes: status.pendingBytes }),
  ...(status.pendingBulk === undefined ? {} : { pendingBulk: status.pendingBulk }),
  ...(status.complete === undefined ? {} : { complete: status.complete }),
  ...(status.incompleteReason === undefined ? {} : { incompleteReason: status.incompleteReason }),
  ...(status.unreadable === undefined ? {} : { unreadable: status.unreadable }),
  ...(status.carried === undefined ? {} : { carried: status.carried }),
  ...(status.unreadablePaths === undefined ? {} : { unreadablePaths: status.unreadablePaths }),
  ...(status.registerRefused === undefined ? {} : { registerRefused: status.registerRefused }),
  ...(status.registerRefusedN === undefined ? {} : { registerRefusedN: status.registerRefusedN }),
  ...(status.registerMissing === undefined ? {} : { registerMissing: status.registerMissing }),
  ...(status.registerRefusals === undefined ? {} : { registerRefusals: status.registerRefusals }),
  ...(status.repairing === undefined ? {} : { repairing: status.repairing }),
  ...(status.bulkBuilding === undefined ? {} : { bulkBuilding: status.bulkBuilding }),
  ...(status.snaps === undefined ? {} : { snaps: status.snaps.map(toClassSnaps) }),
  ...(status.lastSnapError === undefined ? {} : { lastSnapError: status.lastSnapError }),
  ...(status.snapFailingSinceUnixMs === undefined
    ? {}
    : { snapFailingSinceUnixMs: status.snapFailingSinceUnixMs }),
  ...(status.snapsFailed === undefined ? {} : { snapsFailed: status.snapsFailed }),
  ...(status.origin === undefined ? {} : { origin: toCaptureOrigin(status.origin) }),
  ...(status.overdue === undefined
    ? {}
    : {
        overdue: {
          step: status.overdue.step,
          startedUnixMs: status.overdue.startedUnixMs,
          runningMs: status.overdue.runningMs,
          boundMs: status.overdue.boundMs,
        },
      }),
  ...(status.ownerMap === undefined ? {} : { ownerMap: status.ownerMap }),
});

/** Wire → public executor-origin position. */
export const toCaptureOrigin = (origin: CaptureExecutorOrigin): WorkspaceCaptureOrigin => ({
  epoch: origin.epoch,
  launch: origin.launch,
  bootId: origin.bootId,
  bootGeneration: origin.bootGeneration,
  observation: origin.observation,
  ...(origin.headN === undefined ? {} : { headN: origin.headN }),
});

/** Wire → public drain observation. */
export const toCaptureDrain = (drain: WireWorkspaceCaptureDrain): WorkspaceCaptureDrain => ({
  state: drain.state,
  ...(drain.executor === undefined
    ? {}
    : {
        executor: {
          runId: drain.executor.runId,
          kind: drain.executor.adapter,
          resourceId: drain.executor.resourceId,
          ...(drain.executor.reference === undefined
            ? {}
            : { reference: drain.executor.reference }),
          ...(drain.executor.launchId === undefined ? {} : { launchId: drain.executor.launchId }),
        },
      }),
  ...(drain.detail === undefined ? {} : { detail: drain.detail }),
  ...(drain.observedAt === undefined ? {} : { observedAt: drain.observedAt }),
  ...(drain.preservationStartsAt === undefined
    ? {}
    : { preservationStartsAt: drain.preservationStartsAt }),
  ...(drain.discard === undefined
    ? {}
    : {
        discard: { requestedBy: drain.discard.requestedBy, requestedAt: drain.discard.requestedAt },
      }),
  ...(drain.retained === undefined
    ? {}
    : {
        retained: {
          since: drain.retained.since,
          reason: drain.retained.reason,
          recoverable: drain.retained.recoverable,
          recoveryAttempts: drain.retained.recoveryAttempts,
          ...(drain.retained.nextRecoveryAt === undefined
            ? {}
            : { nextRecoveryAt: drain.retained.nextRecoveryAt }),
          ...(drain.retained.lastRecoveryError === undefined
            ? {}
            : { lastRecoveryError: drain.retained.lastRecoveryError }),
        },
      }),
  ...(drain.completion === undefined
    ? {}
    : {
        completion: {
          executorId: drain.completion.executorId,
          epoch: drain.completion.epoch,
          captureN: drain.completion.captureN,
          attestedAt: drain.completion.attestedAt,
          ...(drain.completion.launchId === undefined
            ? {}
            : { launchId: drain.completion.launchId }),
          ...(drain.completion.sealedAt === undefined
            ? {}
            : { sealedAt: drain.completion.sealedAt }),
          ...(drain.completion.origin === undefined
            ? {}
            : { origin: toCaptureOrigin(drain.completion.origin) }),
        },
      }),
});
