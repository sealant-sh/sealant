import { CredentialCipher } from "@sealant/credentials";
import {
  ComputeNodesRepo,
  ComputeNodeTunnelsRepo,
  ControlPlaneEventBus,
  type ComputeNodeTunnel,
} from "@sealant/db";
import { logFailure } from "@sealant/observability";
import { Clock, type Config, Duration, Effect, Layer, type Scope, Stream } from "effect";

import { NodeNotFoundError, NodePairingService, NodeWssClient } from "../../../nodes/index.js";
import * as ResourceTunnelCarrierLayer from "../carrier/layer.js";
import { ResourceTunnelCarrier } from "../carrier/service.js";
import { makeKeyedLock, makeRevocationTracker, tunnelRowToStatus } from "./custody.js";
import { layerUnavailableGateway } from "./docker-gateway.js";
import {
  prepareTunnelOperation,
  refreshWorkspaceLinksOperation,
  rotateTunnelKeysOperation,
  syncActiveTunnelToPeerOperation,
  type TunnelOperationDeps,
} from "./operations.js";
import { handleControlPlaneBusEvent, reconcileAllTunnels, settleTeardownRow } from "./reconcile.js";
import {
  PairedNodeGatewayController,
  PairedNodeResourceTunnelError,
  PairedNodeResourceTunnelManager,
  type ClosePairedNodeResourceTunnelResult,
  type PairedNodeResourceTunnelManagerService,
} from "./service.js";

const CARRIER_SETTLE_TIMEOUT = Duration.seconds(5);

const mapStorageError = () =>
  new PairedNodeResourceTunnelError({
    code: "storage-failed",
    message: "Failed to persist paired-node resource tunnel custody state.",
  });

export const make: Effect.Effect<
  PairedNodeResourceTunnelManager["Service"],
  never,
  | ComputeNodesRepo
  | ComputeNodeTunnelsRepo
  | NodePairingService
  | NodeWssClient
  | ResourceTunnelCarrier
  | PairedNodeGatewayController
  | CredentialCipher
  | ControlPlaneEventBus
  | Scope.Scope
> = Effect.gen(function* () {
  const nodesRepo = yield* ComputeNodesRepo;
  const tunnelsRepo = yield* ComputeNodeTunnelsRepo;
  const pairing = yield* NodePairingService;
  const wssClient = yield* NodeWssClient;
  const carrier = yield* ResourceTunnelCarrier;
  const gatewayController = yield* PairedNodeGatewayController;
  const cipher = yield* CredentialCipher;
  const bus = yield* ControlPlaneEventBus;
  const clock = yield* Clock.Clock;

  const withRunLock = makeKeyedLock();
  const revocations = makeRevocationTracker();
  const currentDate = Effect.map(clock.currentTimeMillis, (ms) => new Date(ms));

  const assertOwner = (
    nodeId: string,
    ownerUserId: string,
  ): Effect.Effect<void, PairedNodeResourceTunnelError> =>
    pairing.assertNodeOwner({ nodeId, ownerUserId }).pipe(
      Effect.asVoid,
      Effect.mapError((error) =>
        error instanceof NodeNotFoundError
          ? new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: "Compute node is not owned by the acting owner or is revoked.",
            })
          : new PairedNodeResourceTunnelError({
              code: "storage-failed",
              message: "Failed to verify compute node ownership.",
            }),
      ),
    );

  const toStatus = (row: ComputeNodeTunnel) =>
    Effect.map(carrier.attached(row.runId), (attached) => tunnelRowToStatus(row, attached));

  const ensureCarrierForRow = (row: ComputeNodeTunnel): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* carrier.ensure({
        kind: "paired-node",
        runId: row.runId,
        nodeId: row.nodeId,
        ownerUserId: row.ownerUserId,
        streamId: row.streamId,
        gateway: { host: row.gatewayHost, port: row.gatewayPort },
        client: wssClient,
        onRevoked: () => revokeNode(row.nodeId).pipe(Effect.asVoid),
      });
      yield* carrier.settled(row.runId).pipe(Effect.timeout(CARRIER_SETTLE_TIMEOUT), Effect.ignore);
    });

  const revokeNode = Effect.fn("sealant.node.revoke_resource_tunnels")(function* (nodeId: string) {
    revocations.bump(nodeId);
    const now = yield* currentDate;
    const affected = yield* tunnelsRepo
      .markNodeRevoked({ nodeId, now })
      .pipe(Effect.catch(() => Effect.succeed([] as readonly ComputeNodeTunnel[])));
    yield* carrier.releaseNode(nodeId);
    // Serialize every server gateway removal under its per-run lock so revocation never races
    // with an in-flight `ensureGateway` or interrupted prepare rollback on the same run.
    for (const row of affected) {
      if (row.state !== "closed") {
        yield* withRunLock(
          row.runId,
          Effect.gen(function* () {
            const latest = yield* tunnelsRepo
              .getByRunId(row.runId)
              .pipe(Effect.catch(() => Effect.succeed(row)));
            if (latest !== undefined && latest.state !== "closed") {
              yield* settleTeardownRow(opDeps, latest, { notifyNode: false });
            }
          }),
        ).pipe(Effect.ignore);
      }
    }
    return affected.length;
  });

  const syncActiveTunnelToPeer = (row: ComputeNodeTunnel): Effect.Effect<void> =>
    syncActiveTunnelToPeerOperation(opDeps, row);

  const opDeps: TunnelOperationDeps = {
    nodesRepo,
    tunnelsRepo,
    wssClient,
    carrier,
    gatewayController,
    cipher,
    currentDate,
    ensureCarrierForRow,
    syncActiveTunnelToPeer,
    revokeNode,
    assertOwner,
    toStatus,
    withRunLock,
    trackRevocation: revocations.track,
  };

  yield* Stream.unwrap(bus.subscribe).pipe(
    Stream.runForEach((event) => handleControlPlaneBusEvent(opDeps, event)),
    logFailure("PairedNodeResourceTunnelManager: control-plane event listener stopped"),
    Effect.forkScoped,
  );

  yield* Effect.addFinalizer(() =>
    tunnelsRepo.listAllActive().pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(rows, (row) => carrier.release(row.runId).pipe(Effect.ignore), {
          discard: true,
        }),
      ),
      Effect.ignore,
    ),
  );

  return PairedNodeResourceTunnelManager.of({
    gatewayAvailable: gatewayController.available !== false,

    prepare: Effect.fn("sealant.node.prepare_paired_resource_tunnel")((input) =>
      prepareTunnelOperation(opDeps, input),
    ),

    rotateKeys: Effect.fn("sealant.node.rotate_resource_tunnel_keys")((input) =>
      rotateTunnelKeysOperation(opDeps, input),
    ),

    get: Effect.fn("sealant.node.get_resource_tunnel")(function* (input) {
      yield* assertOwner(input.nodeId, input.ownerUserId);
      const existing = yield* tunnelsRepo
        .getByRunId(input.runId)
        .pipe(Effect.mapError(mapStorageError));
      if (
        existing === undefined ||
        existing.state !== "active" ||
        existing.nodeId !== input.nodeId ||
        existing.ownerUserId !== input.ownerUserId
      ) {
        return yield* new PairedNodeResourceTunnelError({
          code: "not-found",
          message: `No active resource tunnel found for run '${input.runId}'.`,
        });
      }
      return yield* toStatus(existing);
    }),

    listForNode: Effect.fn("sealant.node.list_resource_tunnels")(function* (input) {
      yield* assertOwner(input.nodeId, input.ownerUserId);
      const rows = yield* tunnelsRepo
        .listActiveForNode({ nodeId: input.nodeId, ownerUserId: input.ownerUserId })
        .pipe(Effect.mapError(mapStorageError));
      return yield* Effect.forEach(rows, toStatus);
    }),

    close: Effect.fn("sealant.node.close_resource_tunnel")((input) =>
      withRunLock(
        input.runId,
        Effect.gen(function* () {
          yield* assertOwner(input.nodeId, input.ownerUserId);
          const pendingRow = yield* tunnelsRepo
            .markTeardownPending({
              runId: input.runId,
              nodeId: input.nodeId,
              ownerUserId: input.ownerUserId,
              now: yield* currentDate,
            })
            .pipe(Effect.mapError(mapStorageError));
          if (pendingRow === null) {
            return { closed: false, pending: false } satisfies ClosePairedNodeResourceTunnelResult;
          }
          const settled = yield* settleTeardownRow(
            opDeps,
            pendingRow,
            input.notifyNode === undefined ? {} : { notifyNode: input.notifyNode },
          );
          return {
            closed: settled.state === "closed",
            pending: settled.state === "teardown_pending",
          } satisfies ClosePairedNodeResourceTunnelResult;
        }),
      ),
    ),

    revokeNode,

    refreshWorkspaceLinks: Effect.fn("sealant.node.refresh_resource_tunnel_links")((workspaceId) =>
      refreshWorkspaceLinksOperation(opDeps, workspaceId),
    ),

    reconcile: () => reconcileAllTunnels(opDeps),
  } satisfies PairedNodeResourceTunnelManagerService);
});

export const layerNoDeps: Layer.Layer<
  PairedNodeResourceTunnelManager,
  never,
  | ComputeNodesRepo
  | ComputeNodeTunnelsRepo
  | NodePairingService
  | NodeWssClient
  | ResourceTunnelCarrier
  | PairedNodeGatewayController
  | CredentialCipher
  | ControlPlaneEventBus
> = Layer.effect(PairedNodeResourceTunnelManager, make);

export const layer: Layer.Layer<
  PairedNodeResourceTunnelManager,
  Config.ConfigError,
  | ComputeNodesRepo
  | ComputeNodeTunnelsRepo
  | NodePairingService
  | NodeWssClient
  | CredentialCipher
  | ControlPlaneEventBus
> = layerNoDeps.pipe(
  Layer.provide(Layer.merge(ResourceTunnelCarrierLayer.layer, layerUnavailableGateway)),
);
