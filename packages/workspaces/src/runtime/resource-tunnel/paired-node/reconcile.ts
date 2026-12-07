import type {
  ComputeNodesRepoService,
  ComputeNodeTunnel,
  ComputeNodeTunnelsRepoService,
  ControlPlaneBusEvent,
} from "@sealant/db";
import { logFailure } from "@sealant/observability";
import { Effect } from "effect";

import type { NodeWssClientService } from "../../../nodes/index.js";
import { pushTeardownTunnelRpc } from "./rpc.js";

export interface PairedNodeTunnelReconcilerDeps {
  readonly nodesRepo: ComputeNodesRepoService;
  readonly tunnelsRepo: ComputeNodeTunnelsRepoService;
  readonly wssClient: NodeWssClientService;
  readonly currentDate: Effect.Effect<Date>;
  readonly ensureCarrierForRow: (row: ComputeNodeTunnel) => Effect.Effect<void>;
  readonly revokeNode: (nodeId: string) => Effect.Effect<number>;
}

/** Attempts to deliver `resource-tunnel.teardown` for one pending row and marks it closed on ack. */
export const retryPendingTeardownRow = (
  deps: PairedNodeTunnelReconcilerDeps,
  row: ComputeNodeTunnel,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const node = yield* deps.nodesRepo
      .getNodeById(row.nodeId)
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (node === undefined || node.revokedAt !== null) {
      yield* deps.revokeNode(row.nodeId);
      return true;
    }
    if (!(yield* deps.wssClient.isConnected(row.nodeId))) {
      return false;
    }
    const acked = yield* pushTeardownTunnelRpc({
      wssClient: deps.wssClient,
      ownerUserId: row.ownerUserId,
      nodeId: row.nodeId,
      runId: row.runId,
      streamId: row.streamId,
      keyGeneration: row.keyGeneration,
    });
    if (!acked) return false;
    const now = yield* deps.currentDate;
    yield* deps.tunnelsRepo.markClosed({ runId: row.runId, now }).pipe(Effect.ignore);
    return true;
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
      yield* retryPendingTeardownRow(deps, row).pipe(Effect.ignore);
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
 * `listen-resumed`) so missed revocations, reconnects, and pending teardowns always converge.
 */
export const reconcileAllTunnels = (deps: PairedNodeTunnelReconcilerDeps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const [pending, active] = yield* Effect.all([
      deps.tunnelsRepo
        .listAllTeardownPending()
        .pipe(Effect.catch(() => Effect.succeed([] as readonly ComputeNodeTunnel[]))),
      deps.tunnelsRepo
        .listAllActive()
        .pipe(Effect.catch(() => Effect.succeed([] as readonly ComputeNodeTunnel[]))),
    ]);

    const revokedChecked = new Map<string, boolean>();
    const isRevokedOrMissing = (nodeId: string) =>
      Effect.gen(function* () {
        const cached = revokedChecked.get(nodeId);
        if (cached !== undefined) return cached;
        const node = yield* deps.nodesRepo
          .getNodeById(nodeId)
          .pipe(Effect.catch(() => Effect.succeed(undefined)));
        const revoked = node === undefined || node.revokedAt !== null;
        revokedChecked.set(nodeId, revoked);
        if (revoked) {
          yield* deps.revokeNode(nodeId);
        }
        return revoked;
      });

    for (const row of pending) {
      if (yield* isRevokedOrMissing(row.nodeId)) continue;
      yield* retryPendingTeardownRow(deps, row).pipe(Effect.ignore);
    }
    for (const row of active) {
      if (yield* isRevokedOrMissing(row.nodeId)) continue;
      if (yield* deps.wssClient.isConnected(row.nodeId)) {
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
