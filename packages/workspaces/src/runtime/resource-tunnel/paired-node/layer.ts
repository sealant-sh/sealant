import { randomUUID } from "node:crypto";

import { CredentialCipher } from "@sealant/credentials";
import {
  ComputeNodesRepo,
  ComputeNodeTunnelsRepo,
  ControlPlaneEventBus,
  type ComputeNodeTunnel,
} from "@sealant/db";
import { logFailure } from "@sealant/observability";
import { Clock, type Config, Duration, Effect, Exit, Layer, type Scope, Stream } from "effect";

import {
  NodeNotFoundError,
  NodeOwnershipError,
  NodePairingService,
  NodeWssClient,
} from "../../../nodes/index.js";
import * as ResourceTunnelCarrierLayer from "../carrier/layer.js";
import { ResourceTunnelCarrier } from "../carrier/service.js";
import { sealTunnelKeyPairs } from "../crypto.js";
import { buildPairedNodeLocalGatewayConfig } from "../local-gateway.js";
import {
  validateGatewayRelayEndpoint,
  validateReachSubnet,
  validateResourceAliases,
} from "../network-policy.js";
import {
  buildTunnelSealContext,
  generateAndSealTunnelKeys,
  makeKeyedLock,
  makeRevocationTracker,
  tunnelRowToStatus,
  unsealTunnelRowKeys,
} from "./custody.js";
import { passthroughGatewayLayer } from "./docker-gateway.js";
import { handleControlPlaneBusEvent, reconcileAllTunnels } from "./reconcile.js";
import { pushConfigureTunnelRpc, pushTeardownTunnelRpc } from "./rpc.js";
import {
  PairedNodeGatewayController,
  PairedNodeResourceTunnelError,
  PairedNodeResourceTunnelManager,
  type PairedNodeResourceTunnelManagerService,
  type PreparedPairedNodeResourceTunnel,
} from "./service.js";

const CARRIER_SETTLE_TIMEOUT = Duration.seconds(5);

const mapStorageError = () =>
  new PairedNodeResourceTunnelError({
    code: "storage-failed",
    message: "Failed to persist paired-node resource tunnel custody state.",
  });

const mapPolicyError = (error: { readonly message: string }) =>
  new PairedNodeResourceTunnelError({
    code: "invalid-policy",
    message: error.message,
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

  const revokeNode = Effect.fn("sealant.node.revoke_resource_tunnels")(function* (nodeId: string) {
    revocations.bump(nodeId);
    const now = yield* currentDate;
    const revokedRunIds = yield* tunnelsRepo
      .markNodeRevoked({ nodeId, now })
      .pipe(Effect.catch(() => Effect.succeed([] as readonly string[])));
    yield* carrier.releaseNode(nodeId);
    for (const runId of revokedRunIds) {
      yield* gatewayController.removeGateway({ runId, nodeId }).pipe(Effect.ignore);
    }
    return revokedRunIds.length;
  });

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

  const reconcilerDeps = {
    nodesRepo,
    tunnelsRepo,
    wssClient,
    currentDate,
    ensureCarrierForRow,
    revokeNode,
  };

  // Subscribe to control-plane events: revocations, node reconnects, and event-bus resyncs.
  yield* Stream.unwrap(bus.subscribe).pipe(
    Stream.runForEach((event) => handleControlPlaneBusEvent(reconcilerDeps, event)),
    logFailure("PairedNodeResourceTunnelManager: control-plane event listener stopped"),
    Effect.forkScoped,
  );

  // Release every carrier held by this process cleanly on scope shutdown.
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
    prepare: Effect.fn("sealant.node.prepare_paired_resource_tunnel")((input) =>
      withRunLock(
        input.runId,
        revocations.track(input.nodeId, (wasRevoked) =>
          Effect.gen(function* () {
            yield* assertOwner(input.nodeId, input.ownerUserId);
            const validatedInputSubnet =
              input.reachSubnet === undefined
                ? undefined
                : (yield* validateReachSubnet(input.reachSubnet).pipe(
                    Effect.mapError(mapPolicyError),
                  )).cidr;
            const validatedInputAliases =
              input.aliases === undefined
                ? undefined
                : yield* validateResourceAliases(input.aliases).pipe(
                    Effect.mapError(mapPolicyError),
                  );
            const validatedInputGateway =
              input.gateway === undefined
                ? undefined
                : yield* validateGatewayRelayEndpoint(input.gateway).pipe(
                    Effect.mapError(mapPolicyError),
                  );

            const existing = yield* tunnelsRepo
              .getByRunId(input.runId)
              .pipe(Effect.mapError(mapStorageError));

            if (existing !== undefined) {
              if (existing.state !== "active") {
                return yield* new PairedNodeResourceTunnelError({
                  code: "unauthorized",
                  message: `Resource tunnel for run '${input.runId}' is in state '${existing.state}' and cannot be reused.`,
                });
              }
              if (
                existing.nodeId !== input.nodeId ||
                existing.ownerUserId !== input.ownerUserId ||
                (validatedInputSubnet !== undefined &&
                  existing.reachSubnet !== validatedInputSubnet)
              ) {
                return yield* new PairedNodeResourceTunnelError({
                  code: "unauthorized",
                  message: `Resource tunnel for run '${input.runId}' is already bound to a different node, owner, or subnet.`,
                });
              }
              const opened = yield* unsealTunnelRowKeys({ cipher, row: existing });
              const ensured = yield* gatewayController.ensureGateway({
                runId: existing.runId,
                nodeId: existing.nodeId,
                ownerUserId: existing.ownerUserId,
                reservationId: existing.reservationId,
                keyGeneration: existing.keyGeneration,
                gatewayPrivateKey: opened.gateway.privateKey,
                gatewayPublicKey: existing.gatewayPublicKey,
                clientPublicKey: existing.clientPublicKey,
                reachSubnet: existing.reachSubnet,
                aliases: validatedInputAliases ?? existing.aliasesJson,
                gateway: validatedInputGateway ?? {
                  host: existing.gatewayHost,
                  port: existing.gatewayPort,
                },
              });
              const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
                runId: existing.runId,
                nodeId: existing.nodeId,
                streamId: existing.streamId,
                keyGeneration: existing.keyGeneration,
                gatewayPublicKey: existing.gatewayPublicKey,
                clientPublicKey: existing.clientPublicKey,
                clientPrivateKey: opened.peer.privateKey,
                reachSubnet: ensured.reachSubnet,
                aliases: ensured.aliases,
              }).pipe(Effect.mapError(mapPolicyError));

              if (input.pushToNode !== false) {
                yield* pushConfigureTunnelRpc({
                  wssClient,
                  ownerUserId: input.ownerUserId,
                  peerConfig,
                });
              }
              if (wasRevoked()) {
                yield* revokeNode(input.nodeId);
                return yield* new PairedNodeResourceTunnelError({
                  code: "unauthorized",
                  message: "Compute node was revoked while preparing its resource tunnel.",
                });
              }
              const now = yield* currentDate;
              const updated =
                (yield* tunnelsRepo
                  .updateActiveConfig({
                    runId: existing.runId,
                    aliases: ensured.aliases,
                    gatewayHost: ensured.gateway.host,
                    gatewayPort: ensured.gateway.port,
                    now,
                  })
                  .pipe(Effect.mapError(mapStorageError))) ?? existing;
              yield* ensureCarrierForRow(updated);
              return {
                status: yield* toStatus(updated),
                gatewayPrivateKey: opened.gateway.privateKey,
                peerConfig,
              } satisfies PreparedPairedNodeResourceTunnel;
            }

            // Reserve a collision-free streamId directly on the authoritative WSS hub.
            const streamId = yield* wssClient
              .reserveResourceTunnelStreamId({
                nodeId: input.nodeId,
                ownerUserId: input.ownerUserId,
              })
              .pipe(
                Effect.mapError((error) =>
                  error instanceof NodeOwnershipError
                    ? new PairedNodeResourceTunnelError({
                        code: "unauthorized",
                        message: "Compute node is not owned by the acting owner or is revoked.",
                      })
                    : new PairedNodeResourceTunnelError({
                        code: "offline",
                        message: "Compute node is offline.",
                      }),
                ),
              );

            const reservationId = randomUUID();
            const now = yield* currentDate;
            let committed = false;
            let gatewayProvisioned = false;
            let preparingInserted = false;

            const rollbackPrepare = Effect.gen(function* () {
              yield* carrier.release(input.runId).pipe(Effect.ignore);
              if (gatewayProvisioned) {
                yield* gatewayController
                  .removeGateway({ runId: input.runId, nodeId: input.nodeId })
                  .pipe(Effect.ignore);
              }
              if (preparingInserted) {
                yield* tunnelsRepo.abortPrepare(input.runId).pipe(Effect.ignore);
              }
            });

            // Guaranteed rollback on failure, defect, OR fiber cancellation before commit.
            return yield* Effect.gen(function* () {
              const provisionalSubnet = validatedInputSubnet ?? "10.255.255.0/27";
              const initialKeys = yield* generateAndSealTunnelKeys({
                cipher,
                runId: input.runId,
                nodeId: input.nodeId,
                ownerUserId: input.ownerUserId,
                reservationId,
                streamId,
                keyGeneration: 1,
                reachSubnet: provisionalSubnet,
              });

              const ensured = yield* gatewayController.ensureGateway({
                runId: input.runId,
                nodeId: input.nodeId,
                ownerUserId: input.ownerUserId,
                reservationId,
                keyGeneration: 1,
                gatewayPrivateKey: initialKeys.gateway.privateKey,
                gatewayPublicKey: initialKeys.gateway.publicKey,
                clientPublicKey: initialKeys.peer.publicKey,
                ...(validatedInputSubnet === undefined
                  ? {}
                  : { reachSubnet: validatedInputSubnet }),
                ...(validatedInputAliases === undefined ? {} : { aliases: validatedInputAliases }),
                ...(validatedInputGateway === undefined ? {} : { gateway: validatedInputGateway }),
              });
              gatewayProvisioned = true;

              // Seal final keys bound strictly to the authoritative allocated reachSubnet.
              const finalSealed =
                ensured.reachSubnet === provisionalSubnet
                  ? initialKeys
                  : yield* sealTunnelKeyPairs({
                      cipher,
                      context: buildTunnelSealContext({
                        runId: input.runId,
                        nodeId: input.nodeId,
                        ownerUserId: input.ownerUserId,
                        reservationId,
                        streamId,
                        keyGeneration: 1,
                        reachSubnet: ensured.reachSubnet,
                        gatewayPublicKey: initialKeys.gateway.publicKey,
                        clientPublicKey: initialKeys.peer.publicKey,
                      }),
                      gateway: initialKeys.gateway,
                      peer: initialKeys.peer,
                    }).pipe(
                      Effect.map((sealedKeys) => ({ ...initialKeys, sealedKeys })),
                      Effect.mapError(
                        () =>
                          new PairedNodeResourceTunnelError({
                            code: "key-custody-failed",
                            message: "Failed to seal WireGuard tunnel keypairs.",
                          }),
                      ),
                    );

              const preparingRow = yield* tunnelsRepo
                .createPreparing({
                  runId: input.runId,
                  nodeId: input.nodeId,
                  ownerUserId: input.ownerUserId,
                  reservationId,
                  streamId,
                  keyGeneration: 1,
                  reachSubnet: ensured.reachSubnet,
                  aliases: ensured.aliases,
                  gatewayHost: ensured.gateway.host,
                  gatewayPort: ensured.gateway.port,
                  gatewayPublicKey: finalSealed.gateway.publicKey,
                  clientPublicKey: finalSealed.peer.publicKey,
                  sealedKeys: finalSealed.sealedKeys,
                  now,
                })
                .pipe(Effect.mapError(mapStorageError));
              preparingInserted = true;

              const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
                runId: preparingRow.runId,
                nodeId: preparingRow.nodeId,
                streamId: preparingRow.streamId,
                keyGeneration: 1,
                gatewayPublicKey: preparingRow.gatewayPublicKey,
                clientPublicKey: preparingRow.clientPublicKey,
                clientPrivateKey: finalSealed.peer.privateKey,
                reachSubnet: preparingRow.reachSubnet,
                aliases: preparingRow.aliasesJson,
              }).pipe(Effect.mapError(mapPolicyError));

              yield* ensureCarrierForRow(preparingRow);
              if (input.pushToNode !== false) {
                yield* pushConfigureTunnelRpc({
                  wssClient,
                  ownerUserId: input.ownerUserId,
                  peerConfig,
                });
              }

              if (wasRevoked()) {
                return yield* new PairedNodeResourceTunnelError({
                  code: "unauthorized",
                  message: "Compute node was revoked while preparing its resource tunnel.",
                });
              }

              const activeRow = yield* tunnelsRepo
                .commitPrepared({
                  runId: preparingRow.runId,
                  reachSubnet: ensured.reachSubnet,
                  aliases: ensured.aliases,
                  gatewayHost: ensured.gateway.host,
                  gatewayPort: ensured.gateway.port,
                  now: yield* currentDate,
                })
                .pipe(Effect.mapError(mapStorageError));
              if (activeRow === null) {
                return yield* new PairedNodeResourceTunnelError({
                  code: "unauthorized",
                  message: "Resource tunnel was cancelled or revoked before commit.",
                });
              }
              committed = true;

              return {
                status: yield* toStatus(activeRow),
                gatewayPrivateKey: finalSealed.gateway.privateKey,
                peerConfig,
              } satisfies PreparedPairedNodeResourceTunnel;
            }).pipe(
              Effect.onExit((exit) =>
                !committed || Exit.isFailure(exit) ? rollbackPrepare : Effect.void,
              ),
            );
          }),
        ),
      ),
    ),

    rotateKeys: Effect.fn("sealant.node.rotate_resource_tunnel_keys")((input) =>
      withRunLock(
        input.runId,
        revocations.track(input.nodeId, (wasRevoked) =>
          Effect.gen(function* () {
            yield* assertOwner(input.nodeId, input.ownerUserId);
            const existing = yield* tunnelsRepo
              .getByRunId(input.runId)
              .pipe(Effect.mapError(mapStorageError));
            if (existing === undefined || existing.state !== "active") {
              return yield* new PairedNodeResourceTunnelError({
                code: "not-found",
                message: `No active resource tunnel found for run '${input.runId}'.`,
              });
            }
            if (existing.nodeId !== input.nodeId || existing.ownerUserId !== input.ownerUserId) {
              return yield* new PairedNodeResourceTunnelError({
                code: "unauthorized",
                message: "Resource tunnel does not belong to the acting owner.",
              });
            }

            // Idempotent staging: if a previous rotation attempt lost its ack, reuse the EXACT
            // staged pending generation & sealed keys instead of drifting server/PC keys.
            let stagedRow = existing;
            if (stagedRow.pendingKeyGeneration === null) {
              const nextGeneration = existing.keyGeneration + 1;
              const generated = yield* generateAndSealTunnelKeys({
                cipher,
                runId: existing.runId,
                nodeId: existing.nodeId,
                ownerUserId: existing.ownerUserId,
                reservationId: existing.reservationId,
                streamId: existing.streamId,
                keyGeneration: nextGeneration,
                reachSubnet: existing.reachSubnet,
              });
              const persisted = yield* tunnelsRepo
                .stagePendingRotation({
                  runId: existing.runId,
                  nodeId: existing.nodeId,
                  ownerUserId: existing.ownerUserId,
                  expectedKeyGeneration: existing.keyGeneration,
                  pendingKeyGeneration: nextGeneration,
                  pendingGatewayPublicKey: generated.gateway.publicKey,
                  pendingClientPublicKey: generated.peer.publicKey,
                  pendingSealedKeys: generated.sealedKeys,
                  now: yield* currentDate,
                })
                .pipe(Effect.mapError(mapStorageError));
              if (persisted === null) {
                return yield* new PairedNodeResourceTunnelError({
                  code: "not-found",
                  message: `No active resource tunnel found for run '${input.runId}'.`,
                });
              }
              stagedRow = persisted;
            }

            const pendingKeys = yield* unsealTunnelRowKeys({
              cipher,
              row: stagedRow,
              pending: true,
            });
            const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
              runId: stagedRow.runId,
              nodeId: stagedRow.nodeId,
              streamId: stagedRow.streamId,
              keyGeneration: pendingKeys.keyGeneration,
              gatewayPublicKey: pendingKeys.gateway.publicKey,
              clientPublicKey: pendingKeys.peer.publicKey,
              clientPrivateKey: pendingKeys.peer.privateKey,
              reachSubnet: stagedRow.reachSubnet,
              aliases: stagedRow.aliasesJson,
            }).pipe(Effect.mapError(mapPolicyError));

            // 1. Apply and verify the new generation on the authoritative server-side gateway.
            yield* gatewayController.ensureGateway({
              runId: stagedRow.runId,
              nodeId: stagedRow.nodeId,
              ownerUserId: stagedRow.ownerUserId,
              reservationId: stagedRow.reservationId,
              keyGeneration: pendingKeys.keyGeneration,
              gatewayPrivateKey: pendingKeys.gateway.privateKey,
              gatewayPublicKey: pendingKeys.gateway.publicKey,
              clientPublicKey: pendingKeys.peer.publicKey,
              reachSubnet: stagedRow.reachSubnet,
              aliases: stagedRow.aliasesJson,
              gateway: { host: stagedRow.gatewayHost, port: stagedRow.gatewayPort },
            });

            // 2. Push and verify the new generation on the paired PC before committing.
            if (input.pushToNode !== false) {
              yield* pushConfigureTunnelRpc({
                wssClient,
                ownerUserId: input.ownerUserId,
                peerConfig,
              });
            }

            if (wasRevoked()) {
              yield* revokeNode(input.nodeId);
              return yield* new PairedNodeResourceTunnelError({
                code: "unauthorized",
                message: "Compute node was revoked during tunnel key rotation.",
              });
            }

            // 3. Both sides applied and verified -> atomically commit the new generation.
            const committed = yield* tunnelsRepo
              .commitPendingRotation({
                runId: stagedRow.runId,
                expectedPendingKeyGeneration: pendingKeys.keyGeneration,
                now: yield* currentDate,
              })
              .pipe(Effect.mapError(mapStorageError));
            if (committed === null) {
              return yield* new PairedNodeResourceTunnelError({
                code: "not-found",
                message: `Resource tunnel '${input.runId}' was closed before key rotation committed.`,
              });
            }

            yield* ensureCarrierForRow(committed);
            return {
              status: yield* toStatus(committed),
              gatewayPrivateKey: pendingKeys.gateway.privateKey,
              peerConfig,
            } satisfies PreparedPairedNodeResourceTunnel;
          }),
        ),
      ),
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
          const now = yield* currentDate;
          // Persist `teardown_pending` BEFORE releasing local/peer resources so retries survive
          // offline PCs, lost RPC acks, and process restarts.
          const pendingRow = yield* tunnelsRepo
            .markTeardownPending({
              runId: input.runId,
              nodeId: input.nodeId,
              ownerUserId: input.ownerUserId,
              now,
            })
            .pipe(Effect.mapError(mapStorageError));
          if (pendingRow === null) {
            return false;
          }

          yield* carrier.release(input.runId);
          yield* gatewayController
            .removeGateway({ runId: input.runId, nodeId: input.nodeId })
            .pipe(Effect.ignore);

          if (input.notifyNode === false) {
            yield* tunnelsRepo
              .markClosed({ runId: input.runId, now: yield* currentDate })
              .pipe(Effect.mapError(mapStorageError));
            return true;
          }

          if (yield* wssClient.isConnected(input.nodeId)) {
            const acked = yield* pushTeardownTunnelRpc({
              wssClient,
              ownerUserId: input.ownerUserId,
              nodeId: input.nodeId,
              runId: pendingRow.runId,
              streamId: pendingRow.streamId,
              keyGeneration: pendingRow.keyGeneration,
            });
            if (acked) {
              yield* tunnelsRepo
                .markClosed({ runId: input.runId, now: yield* currentDate })
                .pipe(Effect.mapError(mapStorageError));
            }
          }
          // When offline or unacknowledged, row stays `teardown_pending` and converges on reconnect/resync.
          return true;
        }),
      ),
    ),

    revokeNode,

    reconcile: () => reconcileAllTunnels(reconcilerDeps),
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
  Layer.provide(Layer.merge(ResourceTunnelCarrierLayer.layer, passthroughGatewayLayer)),
);
