import type {
  ComputeNodesRepoService,
  ComputeNodeTunnel,
  ComputeNodeTunnelsRepoService,
  ControlPlaneBusEvent,
} from "@sealant/db";
import { logFailure } from "@sealant/observability";
import { Effect, Result } from "effect";

import type { NodeWssClientService } from "../../../nodes/index.js";
import type { ResourceTunnelCarrierService } from "../carrier/service.js";
import { pushTeardownTunnelRpc } from "./rpc.js";
import type { PairedNodeGatewayControllerService } from "./service.js";

export interface PairedNodeTunnelReconcilerDeps {
  readonly nodesRepo: ComputeNodesRepoService;
  readonly tunnelsRepo: ComputeNodeTunnelsRepoService;
  readonly wssClient: NodeWssClientService;
  readonly carrier: ResourceTunnelCarrierService;
  readonly gatewayController: PairedNodeGatewayControllerService;
  readonly currentDate: Effect.Effect<Date>;
  readonly ensureCarrierForRow: (row: ComputeNodeTunnel) => Effect.Effect<void>;
  readonly syncActiveTunnelToPeer: (row: ComputeNodeTunnel) => Effect.Effect<void>;
  readonly revokeNode: (nodeId: string) => Effect.Effect<number>;
  readonly withRunLock: <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

const isForeignGatewayHost = (controllerHostId: string | undefined, rowHostId: string): boolean =>
  controllerHostId !== undefined && controllerHostId !== rowHostId;

/**
 * Settles one `teardown_pending` row across BOTH sides (caller must hold `withRunLock(row.runId)`
 * so Docker gateway removal never races with an in-flight `ensureGateway`):
 * 1. Releases the local `ResourceTunnelCarrier`.
 * 2. Verifies `row.gatewayHostId` belongs to this gateway host (leaving foreign-host rows pending
 *    for their owning worker), then runs `removeGateway` uninterruptibly and stamps
 *    `gatewayRemovedAt` ONLY if removal succeeds (never silently ignoring Docker failure).
 * 3. Confirms PC-side teardown (`tornDown === true`), or skips PC RPC when `notifyNode === false`
 *    or the node is CONFIRMED revoked/missing (never on a transient storage lookup error!), and
 *    stamps `peerTornDownAt` ONLY when confirmed.
 *
 * The repository automatically transitions `state` to `"closed"` once BOTH timestamps are set.
 */
export const settleTeardownRow = (
  deps: PairedNodeTunnelReconcilerDeps,
  row: ComputeNodeTunnel,
  options?: { readonly notifyNode?: boolean },
): Effect.Effect<ComputeNodeTunnel> =>
  Effect.gen(function* () {
    let current = row;
    yield* deps.carrier.release(current.runId).pipe(Effect.ignore);

    if (current.gatewayRemovedAt === null) {
      if (isForeignGatewayHost(deps.gatewayController.gatewayHostId, current.gatewayHostId)) {
        yield* Effect.logWarning(
          "PairedNodeResourceTunnelManager: skipping gateway removal owned by a different gateway host.",
        ).pipe(
          Effect.annotateLogs({
            runId: current.runId,
            ownerGatewayHostId: current.gatewayHostId,
            localGatewayHostId: deps.gatewayController.gatewayHostId,
          }),
        );
      } else {
        const removed = yield* Effect.result(
          Effect.uninterruptible(
            deps.gatewayController.removeGateway({
              runId: current.runId,
              nodeId: current.nodeId,
              workspaceId: current.workspaceId,
              gatewayHostId: current.gatewayHostId,
            }),
          ),
        );
        if (Result.isSuccess(removed)) {
          const updated = yield* deps.tunnelsRepo
            .markGatewayRemoved({ runId: current.runId, now: yield* deps.currentDate })
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (updated !== null) current = updated;
        }
      }
    }

    if (current.peerTornDownAt === null) {
      if (options?.notifyNode === false) {
        const updated = yield* deps.tunnelsRepo
          .markPeerTornDown({ runId: current.runId, now: yield* deps.currentDate })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (updated !== null) current = updated;
      } else {
        // Preserve storage lookup errors: NEVER treat a transient DB failure as node missing/revoked.
        const nodeResult = yield* Effect.result(deps.nodesRepo.getNodeById(current.nodeId));
        if (Result.isFailure(nodeResult)) {
          yield* Effect.logWarning(
            "PairedNodeResourceTunnelManager: skipping peer teardown status check after storage lookup error; will retry.",
          ).pipe(Effect.annotateLogs({ nodeId: current.nodeId, runId: current.runId }));
        } else {
          const node = nodeResult.success;
          if (node === undefined || node.revokedAt !== null) {
            const updated = yield* deps.tunnelsRepo
              .markPeerTornDown({ runId: current.runId, now: yield* deps.currentDate })
              .pipe(Effect.catch(() => Effect.succeed(null)));
            if (updated !== null) current = updated;
          } else if (yield* deps.wssClient.isConnected(current.nodeId)) {
            const acked = yield* pushTeardownTunnelRpc({
              wssClient: deps.wssClient,
              ownerUserId: current.ownerUserId,
              nodeId: current.nodeId,
              runId: current.runId,
              streamId: current.streamId,
              keyGeneration: current.keyGeneration,
            });
            if (acked) {
              const updated = yield* deps.tunnelsRepo
                .markPeerTornDown({ runId: current.runId, now: yield* deps.currentDate })
                .pipe(Effect.catch(() => Effect.succeed(null)));
              if (updated !== null) current = updated;
            }
          }
        }
      }
    }

    return current;
  });

/** Reconciles pending teardowns, pending rotations/link updates, and active carriers on reconnect. */
export const reconcileNodeConnected = (
  deps: PairedNodeTunnelReconcilerDeps,
  nodeId: string,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const nodeResult = yield* Effect.result(deps.nodesRepo.getNodeById(nodeId));
    if (Result.isFailure(nodeResult)) {
      yield* Effect.logWarning(
        "PairedNodeResourceTunnelManager: skipping node-connected reconcile after storage lookup error; will retry.",
      ).pipe(Effect.annotateLogs({ nodeId }));
      return;
    }
    const node = nodeResult.success;
    if (node === undefined || node.revokedAt !== null) {
      yield* deps.revokeNode(nodeId);
      return;
    }
    const pending = yield* deps.tunnelsRepo
      .listTeardownPendingForNode(nodeId)
      .pipe(Effect.catch(() => Effect.succeed([] as readonly ComputeNodeTunnel[])));
    for (const row of pending) {
      yield* deps.withRunLock(row.runId, settleTeardownRow(deps, row)).pipe(Effect.ignore);
    }
    const active = yield* deps.tunnelsRepo
      .listActiveForNode({ nodeId, ownerUserId: node.ownerUserId })
      .pipe(Effect.catch(() => Effect.succeed([] as readonly ComputeNodeTunnel[])));
    for (const row of active) {
      yield* deps.syncActiveTunnelToPeer(row).pipe(Effect.ignore);
      const latest = yield* deps.tunnelsRepo
        .getByRunId(row.runId)
        .pipe(Effect.catch(() => Effect.succeed(row)));
      if (latest !== undefined && latest.state === "active") {
        yield* deps.ensureCarrierForRow(latest).pipe(Effect.ignore);
      }
    }
  });

/**
 * Full reconciliation pass run on control-plane event-bus `resync` and periodic worker sweeps:
 * - Atomically claims ONLY lease-expired `preparing` rows via conditional DB update
 *   (`claimAbandonedPreparing` checking exact `state = 'preparing'` and `reservationId`) so a
 *   concurrently preparing/committing worker is never torn down.
 * - Settles all `teardown_pending` rows under per-run locks.
 * - Sweeps confirmed revoked nodes (skipping on transient DB errors), resumes staged pending key
 *   rotations, pushes missed link updates to reconnected PCs, and re-ensures active carriers.
 */
export const reconcileAllTunnels = (deps: PairedNodeTunnelReconcilerDeps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const [preparing, pending, active] = yield* Effect.all([
      deps.tunnelsRepo
        .listAllPreparing()
        .pipe(Effect.catch(() => Effect.succeed([] as readonly ComputeNodeTunnel[]))),
      deps.tunnelsRepo
        .listAllTeardownPending()
        .pipe(Effect.catch(() => Effect.succeed([] as readonly ComputeNodeTunnel[]))),
      deps.tunnelsRepo
        .listAllActive()
        .pipe(Effect.catch(() => Effect.succeed([] as readonly ComputeNodeTunnel[]))),
    ]);

    for (const row of preparing) {
      // Acquire `withRunLock` BEFORE checking expiry or calling `claimAbandonedPreparing` so a
      // live `prepare` on this worker (even one running past its initial lease) is NEVER reclaimed
      // until its locked prepare + non-cancellable Docker work has finished.
      yield* deps
        .withRunLock(
          row.runId,
          Effect.gen(function* () {
            const latest = yield* deps.tunnelsRepo
              .getByRunId(row.runId)
              .pipe(Effect.catch(() => Effect.succeed(undefined)));
            if (
              latest === undefined ||
              latest.state !== "preparing" ||
              latest.reservationId !== row.reservationId
            ) {
              return;
            }
            const now = yield* deps.currentDate;
            if (
              latest.prepareLeaseUntil !== null &&
              latest.prepareLeaseUntil.getTime() > now.getTime()
            ) {
              return;
            }
            const claimed = yield* deps.tunnelsRepo
              .claimAbandonedPreparing({
                runId: latest.runId,
                expectedReservationId: latest.reservationId,
                now,
              })
              .pipe(Effect.catch(() => Effect.succeed(null)));
            if (claimed !== null) {
              yield* settleTeardownRow(deps, claimed);
            }
          }),
        )
        .pipe(Effect.ignore);
    }

    for (const row of pending) {
      yield* deps.withRunLock(row.runId, settleTeardownRow(deps, row)).pipe(Effect.ignore);
    }

    const nodeLookupState = new Map<string, "active" | "revoked" | "storage-error">();
    for (const row of active) {
      let status = nodeLookupState.get(row.nodeId);
      if (status === undefined) {
        const nodeResult = yield* Effect.result(deps.nodesRepo.getNodeById(row.nodeId));
        if (Result.isFailure(nodeResult)) {
          yield* Effect.logWarning(
            "PairedNodeResourceTunnelManager: skipping node revocation check after storage lookup error; will retry.",
          ).pipe(Effect.annotateLogs({ nodeId: row.nodeId }));
          status = "storage-error";
        } else {
          const node = nodeResult.success;
          status = node === undefined || node.revokedAt !== null ? "revoked" : "active";
          if (status === "revoked") {
            yield* deps.revokeNode(row.nodeId);
          }
        }
        nodeLookupState.set(row.nodeId, status);
      }
      if (status === "active" && (yield* deps.wssClient.isConnected(row.nodeId))) {
        yield* deps.syncActiveTunnelToPeer(row).pipe(Effect.ignore);
        const latest = yield* deps.tunnelsRepo
          .getByRunId(row.runId)
          .pipe(Effect.catch(() => Effect.succeed(row)));
        if (latest !== undefined && latest.state === "active") {
          yield* deps.ensureCarrierForRow(latest).pipe(Effect.ignore);
        }
      }
    }
  });

export const handleControlPlaneBusEvent = (
  deps: PairedNodeTunnelReconcilerDeps,
  event: ControlPlaneBusEvent,
): Effect.Effect<void> => {
  if (event.type === "compute_node.revoked") {
    return deps
      .revokeNode(event.nodeId)
      .pipe(
        Effect.asVoid,
        logFailure("PairedNodeResourceTunnelManager: revocation sweep failed"),
        Effect.ignore,
      );
  }
  if (event.type === "compute_node.connected") {
    return reconcileNodeConnected(deps, event.nodeId).pipe(
      logFailure("PairedNodeResourceTunnelManager: node-connected reconcile failed"),
      Effect.ignore,
    );
  }
  if (event.type === "resync") {
    return reconcileAllTunnels(deps).pipe(
      logFailure("PairedNodeResourceTunnelManager: resync reconcile failed"),
      Effect.ignore,
    );
  }
  return Effect.void;
};
