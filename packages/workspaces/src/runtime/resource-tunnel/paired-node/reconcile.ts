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
  readonly inFlightPrepares: ReadonlySet<string>;
  readonly currentDate: Effect.Effect<Date>;
  readonly ensureCarrierForRow: (row: ComputeNodeTunnel) => Effect.Effect<void>;
  readonly revokeNode: (nodeId: string) => Effect.Effect<number>;
}

/**
 * Settles one `teardown_pending` row across BOTH sides:
 * 1. Releases the local `ResourceTunnelCarrier`.
 * 2. Removes the server-side Docker gateway (using immutable persisted `workspaceId`) and stamps
 *    `gatewayRemovedAt` ONLY if removal succeeds (never silently ignoring Docker failure).
 * 3. Confirms PC-side teardown (`tornDown === true`), or skips PC RPC when `notifyNode === false`
 *    or the node is already revoked/missing, and stamps `peerTornDownAt` ONLY when confirmed.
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
      const removed = yield* Effect.result(
        deps.gatewayController.removeGateway({
          runId: current.runId,
          nodeId: current.nodeId,
          workspaceId: current.workspaceId,
        }),
      );
      if (Result.isSuccess(removed)) {
        const updated = yield* deps.tunnelsRepo
          .markGatewayRemoved({ runId: current.runId, now: yield* deps.currentDate })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (updated !== null) current = updated;
      }
    }

    if (current.peerTornDownAt === null) {
      if (options?.notifyNode === false) {
        const updated = yield* deps.tunnelsRepo
          .markPeerTornDown({ runId: current.runId, now: yield* deps.currentDate })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (updated !== null) current = updated;
      } else {
        const node = yield* deps.nodesRepo
          .getNodeById(current.nodeId)
          .pipe(Effect.catch(() => Effect.succeed(undefined)));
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

    return current;
  });

/** Reconciles pending teardowns and active carriers for one node that just connected. */
export const reconcileNodeConnected = (
  deps: PairedNodeTunnelReconcilerDeps,
  nodeId: string,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const node = yield* deps.nodesRepo
      .getNodeById(nodeId)
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (node === undefined || node.revokedAt !== null) {
      yield* deps.revokeNode(nodeId);
      return;
    }
    const pending = yield* deps.tunnelsRepo
      .listTeardownPendingForNode(nodeId)
      .pipe(Effect.catch(() => Effect.succeed([] as readonly ComputeNodeTunnel[])));
    for (const row of pending) {
      yield* settleTeardownRow(deps, row).pipe(Effect.ignore);
    }
    const active = yield* deps.tunnelsRepo
      .listActiveForNode({ nodeId, ownerUserId: node.ownerUserId })
      .pipe(Effect.catch(() => Effect.succeed([] as readonly ComputeNodeTunnel[])));
    for (const row of active) {
      yield* deps.ensureCarrierForRow(row).pipe(Effect.ignore);
    }
  });

/**
 * Full reconciliation pass run on control-plane event-bus `resync` (`subscribed`, `lagged`,
 * `listen-resumed`):
 * - Converts stranded `preparing` rows (not actively running in this process) to `teardown_pending`
 *   and settles both Docker gateway removal and PC teardown.
 * - Settles all `teardown_pending` rows (including gateways left behind after revocation during
 *   worker downtime!).
 * - Sweeps revoked nodes and re-ensures active carriers for connected nodes.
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
      if (deps.inFlightPrepares.has(row.runId)) continue;
      const transitioned = yield* deps.tunnelsRepo
        .markTeardownPending({
          runId: row.runId,
          nodeId: row.nodeId,
          ownerUserId: row.ownerUserId,
          now: yield* deps.currentDate,
        })
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (transitioned !== null) {
        yield* settleTeardownRow(deps, transitioned).pipe(Effect.ignore);
      }
    }

    for (const row of pending) {
      yield* settleTeardownRow(deps, row).pipe(Effect.ignore);
    }

    const revokedChecked = new Map<string, boolean>();
    for (const row of active) {
      let revoked = revokedChecked.get(row.nodeId);
      if (revoked === undefined) {
        const node = yield* deps.nodesRepo
          .getNodeById(row.nodeId)
          .pipe(Effect.catch(() => Effect.succeed(undefined)));
        revoked = node === undefined || node.revokedAt !== null;
        revokedChecked.set(row.nodeId, revoked);
        if (revoked) {
          yield* deps.revokeNode(row.nodeId);
        }
      }
      if (!revoked && (yield* deps.wssClient.isConnected(row.nodeId))) {
        yield* deps.ensureCarrierForRow(row).pipe(Effect.ignore);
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
