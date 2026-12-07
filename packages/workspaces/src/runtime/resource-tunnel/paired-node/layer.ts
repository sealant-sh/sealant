import { randomUUID } from "node:crypto";

import { CredentialCipher } from "@sealant/credentials";
import { ControlPlaneEventBus } from "@sealant/db";
import { logFailure } from "@sealant/observability";
import {
  Clock,
  type Config,
  Duration,
  Effect,
  Layer,
  Redacted,
  Result,
  type Scope,
  Semaphore,
  Stream,
} from "effect";

import {
  NodeNotFoundError,
  NodeOfflineError,
  NodeOwnershipError,
  NodePairingService,
  NodeWssClient,
} from "../../../nodes/index.js";
import * as ResourceTunnelCarrierLayer from "../carrier/layer.js";
import { ResourceTunnelCarrier } from "../carrier/service.js";
import { generateWireGuardKeyPair, sealTunnelKeyPairs, unsealTunnelKeyPairs } from "../crypto.js";
import {
  buildPairedNodeLocalGatewayConfig,
  type PairedNodeLocalGatewayConfig,
} from "../local-gateway.js";
import {
  RESOURCE_TUNNEL_CIDR,
  RESOURCE_TUNNEL_CLIENT_IP,
  RESOURCE_TUNNEL_DNS_IP,
  RESOURCE_TUNNEL_GATEWAY_IP,
  RESOURCE_TUNNEL_MTU,
  validateGatewayRelayEndpoint,
  validateReachSubnet,
  validateResourceAliases,
  type GatewayRelayEndpoint,
} from "../network-policy.js";
import {
  PairedNodeResourceTunnelError,
  PairedNodeResourceTunnelManager,
  type PairedNodeResourceTunnelManagerService,
  type PairedNodeResourceTunnelStatus,
  type PreparedPairedNodeResourceTunnel,
} from "./service.js";

const CONFIGURE_RPC_TIMEOUT = Duration.seconds(15);
const TEARDOWN_RPC_TIMEOUT = Duration.seconds(10);
const CARRIER_SETTLE_TIMEOUT = Duration.seconds(5);
const INITIAL_TUNNEL_STREAM_ID = 1000;

const makeKeyedLock = () => {
  const locks = new Map<string, { semaphore: Semaphore.Semaphore; waiters: number }>();
  return <A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      let entry = locks.get(key);
      if (entry === undefined) {
        entry = { semaphore: Semaphore.makeUnsafe(1), waiters: 0 };
        locks.set(key, entry);
      }
      entry.waiters += 1;
      const locked = entry;
      return locked.semaphore.withPermit(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            locked.waiters -= 1;
            if (locked.waiters === 0 && locks.get(key) === locked) {
              locks.delete(key);
            }
          }),
        ),
      );
    });
};

interface StoredPairedNodeTunnel {
  readonly runId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly reservationId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly reachSubnet: string;
  readonly aliases: ReadonlyArray<string>;
  readonly gateway: GatewayRelayEndpoint;
  readonly gatewayPublicKey: string;
  readonly clientPublicKey: string;
  /** Encrypted gateway + client private keys sealed via `CredentialCipher` (never plaintext). */
  readonly sealedKeys: string;
  readonly createdAt: Date;
  readonly rotatedAt: Date | null;
}

const sealContext = (
  record: Omit<StoredPairedNodeTunnel, "sealedKeys" | "createdAt" | "rotatedAt">,
) => ({
  format: "sealant-paired-node-tunnel-keys-v1",
  runId: record.runId,
  nodeId: record.nodeId,
  ownerUserId: record.ownerUserId,
  reservationId: record.reservationId,
  streamId: record.streamId,
  keyGeneration: record.keyGeneration,
  reachSubnet: record.reachSubnet,
  gatewayPublicKey: record.gatewayPublicKey,
  clientPublicKey: record.clientPublicKey,
});

const serializePeerConfigForRpc = (
  config: PairedNodeLocalGatewayConfig,
): Readonly<Record<string, unknown>> => ({
  format: config.format,
  runId: config.runId,
  nodeId: config.nodeId,
  streamId: config.streamId,
  keyGeneration: config.keyGeneration,
  tunnelCidr: config.tunnelCidr,
  gatewayIp: config.gatewayIp,
  clientIp: config.clientIp,
  dnsIp: config.dnsIp,
  mtu: config.mtu,
  keepaliveSeconds: config.keepaliveSeconds,
  gatewayPublicKey: config.gatewayPublicKey,
  clientPublicKey: config.clientPublicKey,
  clientPrivateKey: Redacted.value(config.clientPrivateKey),
  reachSubnet: config.reachSubnet,
  allowedIps: [...config.allowedIps],
  aliases: [...config.aliases],
});

export const make: Effect.Effect<
  PairedNodeResourceTunnelManager["Service"],
  never,
  | NodePairingService
  | NodeWssClient
  | ResourceTunnelCarrier
  | CredentialCipher
  | ControlPlaneEventBus
  | Scope.Scope
> = Effect.gen(function* () {
  const pairing = yield* NodePairingService;
  const wssClient = yield* NodeWssClient;
  const carrier = yield* ResourceTunnelCarrier;
  const cipher = yield* CredentialCipher;
  const bus = yield* ControlPlaneEventBus;
  const clock = yield* Clock.Clock;

  const activeTunnels = new Map<string, StoredPairedNodeTunnel>();
  const revokedEpochs = new Map<string, number>();
  const withRunLock = makeKeyedLock();
  let nextStreamId = INITIAL_TUNNEL_STREAM_ID;

  const currentDate = Effect.map(clock.currentTimeMillis, (ms) => new Date(ms));

  const allocateTunnelStreamId = (nodeId: string): number => {
    const used = new Set<number>();
    for (const entry of activeTunnels.values()) {
      if (entry.nodeId === nodeId) used.add(entry.streamId);
    }
    for (let attempts = 0; attempts < 65_536; attempts += 1) {
      const candidate = nextStreamId;
      nextStreamId = candidate >= 0x7fff_fffe ? INITIAL_TUNNEL_STREAM_ID : candidate + 1;
      if (!used.has(candidate)) return candidate;
    }
    return nextStreamId++;
  };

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
              message: `Compute node '${nodeId}' is not owned by the acting owner or is revoked.`,
            })
          : new PairedNodeResourceTunnelError({
              code: "configure-failed",
              message: error.message,
            }),
      ),
    );

  const toStatus = (
    record: StoredPairedNodeTunnel,
  ): Effect.Effect<PairedNodeResourceTunnelStatus> =>
    Effect.map(carrier.attached(record.runId), (attached) => ({
      runId: record.runId,
      nodeId: record.nodeId,
      ownerUserId: record.ownerUserId,
      streamId: record.streamId,
      keyGeneration: record.keyGeneration,
      reachSubnet: record.reachSubnet,
      aliases: record.aliases,
      gatewayPublicKey: record.gatewayPublicKey,
      clientPublicKey: record.clientPublicKey,
      tunnelCidr: RESOURCE_TUNNEL_CIDR,
      gatewayIp: RESOURCE_TUNNEL_GATEWAY_IP,
      clientIp: RESOURCE_TUNNEL_CLIENT_IP,
      dnsIp: RESOURCE_TUNNEL_DNS_IP,
      mtu: RESOURCE_TUNNEL_MTU,
      attached,
      createdAt: record.createdAt,
      rotatedAt: record.rotatedAt,
    }));

  const revokeNode = Effect.fn("sealant.node.revoke_resource_tunnels")(function* (nodeId: string) {
    revokedEpochs.set(nodeId, (revokedEpochs.get(nodeId) ?? 0) + 1);
    const matching: Array<string> = [];
    for (const [runId, record] of activeTunnels) {
      if (record.nodeId === nodeId) matching.push(runId);
    }
    for (const runId of matching) {
      activeTunnels.delete(runId);
    }
    yield* carrier.releaseNode(nodeId);
    return matching.length;
  });

  // Immediately tear down all active tunnels and wipe sealed key references on node revocation.
  yield* Stream.unwrap(bus.subscribe).pipe(
    Stream.runForEach((event) =>
      event.type === "compute_node.revoked"
        ? revokeNode(event.nodeId).pipe(
            Effect.asVoid,
            logFailure("PairedNodeResourceTunnelManager: revocation sweep failed"),
            Effect.ignore,
          )
        : Effect.void,
    ),
    logFailure("PairedNodeResourceTunnelManager: control-plane event listener stopped"),
    Effect.forkScoped,
  );

  // Release every carrier and wipe in-memory sealed references cleanly on layer scope shutdown.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const runIds = Array.from(activeTunnels.keys());
      activeTunnels.clear();
      for (const runId of runIds) {
        yield* carrier.release(runId).pipe(Effect.ignore);
      }
    }),
  );

  const pushConfigureRpc = (
    ownerUserId: string,
    peerConfig: PairedNodeLocalGatewayConfig,
  ): Effect.Effect<void, PairedNodeResourceTunnelError> =>
    wssClient
      .callRpc({
        nodeId: peerConfig.nodeId,
        ownerUserId,
        timeout: CONFIGURE_RPC_TIMEOUT,
        request: {
          method: "resource-tunnel.configure",
          params: serializePeerConfigForRpc(peerConfig),
        },
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError((error) => {
          if (error instanceof NodeOwnershipError) {
            return new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: error.message,
            });
          }
          if (error instanceof NodeOfflineError) {
            return new PairedNodeResourceTunnelError({
              code: "offline",
              message: error.message,
            });
          }
          return new PairedNodeResourceTunnelError({
            code: "configure-failed",
            message:
              "message" in error
                ? error.message
                : "Failed to configure paired-node resource tunnel.",
          });
        }),
      );

  const unsealRecord = (record: StoredPairedNodeTunnel) =>
    unsealTunnelKeyPairs({
      cipher,
      sealedKeys: record.sealedKeys,
      expectedContext: sealContext(record),
      expectedGatewayPublicKey: record.gatewayPublicKey,
      expectedPeerPublicKey: record.clientPublicKey,
    }).pipe(
      Effect.mapError(
        (error) =>
          new PairedNodeResourceTunnelError({
            code: "key-custody-failed",
            message: error.message,
          }),
      ),
    );

  const generateSealedRecord = (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly reservationId: string;
    readonly streamId: number;
    readonly keyGeneration: number;
    readonly reachSubnet: string;
    readonly aliases: ReadonlyArray<string>;
    readonly gateway: GatewayRelayEndpoint;
    readonly createdAt: Date;
    readonly rotatedAt: Date | null;
  }) =>
    Effect.gen(function* () {
      const keys = yield* Effect.try({
        try: () => ({
          gateway: generateWireGuardKeyPair(),
          peer: generateWireGuardKeyPair(),
        }),
        catch: () =>
          new PairedNodeResourceTunnelError({
            code: "key-custody-failed",
            message: "Failed to generate X25519 WireGuard keypairs.",
          }),
      });
      const base = {
        runId: input.runId,
        nodeId: input.nodeId,
        ownerUserId: input.ownerUserId,
        reservationId: input.reservationId,
        streamId: input.streamId,
        keyGeneration: input.keyGeneration,
        reachSubnet: input.reachSubnet,
        aliases: input.aliases,
        gateway: input.gateway,
        gatewayPublicKey: keys.gateway.publicKey,
        clientPublicKey: keys.peer.publicKey,
      };
      const sealedKeys = yield* sealTunnelKeyPairs({
        cipher,
        context: sealContext(base),
        gateway: keys.gateway,
        peer: keys.peer,
      }).pipe(
        Effect.mapError(
          (error) =>
            new PairedNodeResourceTunnelError({
              code: "key-custody-failed",
              message: error.message,
            }),
        ),
      );
      const record: StoredPairedNodeTunnel = {
        ...base,
        sealedKeys,
        createdAt: input.createdAt,
        rotatedAt: input.rotatedAt,
      };
      return { record, keys };
    });

  const ensureCarrierForRecord = (record: StoredPairedNodeTunnel): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* carrier.ensure({
        kind: "paired-node",
        runId: record.runId,
        nodeId: record.nodeId,
        ownerUserId: record.ownerUserId,
        streamId: record.streamId,
        gateway: record.gateway,
        client: wssClient,
        onRevoked: () => revokeNode(record.nodeId).pipe(Effect.asVoid),
      });
      yield* carrier
        .settled(record.runId)
        .pipe(Effect.timeout(CARRIER_SETTLE_TIMEOUT), Effect.ignore);
    });

  return PairedNodeResourceTunnelManager.of({
    prepare: Effect.fn("sealant.node.prepare_paired_resource_tunnel")((input) =>
      withRunLock(
        input.runId,
        Effect.gen(function* () {
          const startRevokedEpoch = revokedEpochs.get(input.nodeId) ?? 0;
          yield* assertOwner(input.nodeId, input.ownerUserId);
          const subnet = yield* validateReachSubnet(input.reachSubnet).pipe(
            Effect.mapError(
              (error) =>
                new PairedNodeResourceTunnelError({
                  code: "invalid-policy",
                  message: error.message,
                }),
            ),
          );
          const aliases = yield* validateResourceAliases(input.aliases).pipe(
            Effect.mapError(
              (error) =>
                new PairedNodeResourceTunnelError({
                  code: "invalid-policy",
                  message: error.message,
                }),
            ),
          );
          const gateway = yield* validateGatewayRelayEndpoint(input.gateway).pipe(
            Effect.mapError(
              (error) =>
                new PairedNodeResourceTunnelError({
                  code: "invalid-policy",
                  message: error.message,
                }),
            ),
          );

          const existing = activeTunnels.get(input.runId);
          if (existing !== undefined) {
            if (
              existing.nodeId !== input.nodeId ||
              existing.ownerUserId !== input.ownerUserId ||
              existing.reachSubnet !== subnet.cidr
            ) {
              return yield* new PairedNodeResourceTunnelError({
                code: "unauthorized",
                message: `Resource tunnel for run '${input.runId}' is already bound to a different node, owner, or subnet.`,
              });
            }
            const opened = yield* unsealRecord(existing);
            const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
              runId: existing.runId,
              nodeId: existing.nodeId,
              streamId: existing.streamId,
              keyGeneration: existing.keyGeneration,
              gatewayPublicKey: existing.gatewayPublicKey,
              clientPublicKey: existing.clientPublicKey,
              clientPrivateKey: opened.peer.privateKey,
              reachSubnet: existing.reachSubnet,
              aliases,
            }).pipe(
              Effect.mapError(
                (error) =>
                  new PairedNodeResourceTunnelError({
                    code: "invalid-policy",
                    message: error.message,
                  }),
              ),
            );
            const updatedRecord: StoredPairedNodeTunnel = { ...existing, aliases, gateway };
            if (input.pushToNode !== false) {
              yield* pushConfigureRpc(input.ownerUserId, peerConfig);
            }
            if ((revokedEpochs.get(input.nodeId) ?? 0) !== startRevokedEpoch) {
              activeTunnels.delete(existing.runId);
              yield* carrier.release(existing.runId).pipe(Effect.ignore);
              return yield* new PairedNodeResourceTunnelError({
                code: "unauthorized",
                message: `Compute node '${input.nodeId}' was revoked while preparing its resource tunnel.`,
              });
            }
            activeTunnels.set(existing.runId, updatedRecord);
            yield* ensureCarrierForRecord(updatedRecord);
            const status = yield* toStatus(updatedRecord);
            return {
              status,
              gatewayPrivateKey: opened.gateway.privateKey,
              peerConfig,
            } satisfies PreparedPairedNodeResourceTunnel;
          }

          if (!(yield* wssClient.isConnected(input.nodeId))) {
            return yield* new PairedNodeResourceTunnelError({
              code: "offline",
              message: `Compute node '${input.nodeId}' is offline.`,
            });
          }

          const now = yield* currentDate;
          const streamId = allocateTunnelStreamId(input.nodeId);
          const { record, keys } = yield* generateSealedRecord({
            runId: input.runId,
            nodeId: input.nodeId,
            ownerUserId: input.ownerUserId,
            reservationId: randomUUID(),
            streamId,
            keyGeneration: 1,
            reachSubnet: subnet.cidr,
            aliases,
            gateway,
            createdAt: now,
            rotatedAt: null,
          });

          // Verify round-trip unsealing before exposing any keys or starting the carrier.
          const verified = yield* unsealRecord(record);
          const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
            runId: record.runId,
            nodeId: record.nodeId,
            streamId: record.streamId,
            keyGeneration: record.keyGeneration,
            gatewayPublicKey: record.gatewayPublicKey,
            clientPublicKey: record.clientPublicKey,
            clientPrivateKey: verified.peer.privateKey,
            reachSubnet: record.reachSubnet,
            aliases: record.aliases,
          }).pipe(
            Effect.mapError(
              (error) =>
                new PairedNodeResourceTunnelError({
                  code: "invalid-policy",
                  message: error.message,
                }),
            ),
          );

          activeTunnels.set(record.runId, record);
          yield* ensureCarrierForRecord(record);

          if (input.pushToNode !== false) {
            const pushed = yield* Effect.result(pushConfigureRpc(input.ownerUserId, peerConfig));
            if (Result.isFailure(pushed)) {
              activeTunnels.delete(record.runId);
              yield* carrier.release(record.runId).pipe(Effect.ignore);
              return yield* Effect.fail(pushed.failure);
            }
          }

          if ((revokedEpochs.get(input.nodeId) ?? 0) !== startRevokedEpoch) {
            activeTunnels.delete(record.runId);
            yield* carrier.release(record.runId).pipe(Effect.ignore);
            return yield* new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: `Compute node '${input.nodeId}' was revoked while preparing its resource tunnel.`,
            });
          }

          const status = yield* toStatus(record);
          return {
            status,
            gatewayPrivateKey: keys.gateway.privateKey,
            peerConfig,
          } satisfies PreparedPairedNodeResourceTunnel;
        }),
      ),
    ),

    rotateKeys: Effect.fn("sealant.node.rotate_resource_tunnel_keys")((input) =>
      withRunLock(
        input.runId,
        Effect.gen(function* () {
          const startRevokedEpoch = revokedEpochs.get(input.nodeId) ?? 0;
          yield* assertOwner(input.nodeId, input.ownerUserId);
          const existing = activeTunnels.get(input.runId);
          if (existing === undefined) {
            return yield* new PairedNodeResourceTunnelError({
              code: "not-found",
              message: `No active resource tunnel found for run '${input.runId}'.`,
            });
          }
          if (existing.nodeId !== input.nodeId || existing.ownerUserId !== input.ownerUserId) {
            return yield* new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: `Resource tunnel for run '${input.runId}' does not belong to node '${input.nodeId}' / acting owner.`,
            });
          }

          const now = yield* currentDate;
          const { record, keys } = yield* generateSealedRecord({
            runId: existing.runId,
            nodeId: existing.nodeId,
            ownerUserId: existing.ownerUserId,
            reservationId: existing.reservationId,
            streamId: existing.streamId,
            keyGeneration: existing.keyGeneration + 1,
            reachSubnet: existing.reachSubnet,
            aliases: existing.aliases,
            gateway: existing.gateway,
            createdAt: existing.createdAt,
            rotatedAt: now,
          });

          const verified = yield* unsealRecord(record);
          const peerConfig = yield* buildPairedNodeLocalGatewayConfig({
            runId: record.runId,
            nodeId: record.nodeId,
            streamId: record.streamId,
            keyGeneration: record.keyGeneration,
            gatewayPublicKey: record.gatewayPublicKey,
            clientPublicKey: record.clientPublicKey,
            clientPrivateKey: verified.peer.privateKey,
            reachSubnet: record.reachSubnet,
            aliases: record.aliases,
          }).pipe(
            Effect.mapError(
              (error) =>
                new PairedNodeResourceTunnelError({
                  code: "invalid-policy",
                  message: error.message,
                }),
            ),
          );

          if (input.pushToNode !== false) {
            yield* pushConfigureRpc(input.ownerUserId, peerConfig);
          }

          if ((revokedEpochs.get(input.nodeId) ?? 0) !== startRevokedEpoch) {
            activeTunnels.delete(record.runId);
            yield* carrier.release(record.runId).pipe(Effect.ignore);
            return yield* new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: `Compute node '${input.nodeId}' was revoked during tunnel key rotation.`,
            });
          }

          activeTunnels.set(record.runId, record);
          yield* ensureCarrierForRecord(record);
          const status = yield* toStatus(record);
          return {
            status,
            gatewayPrivateKey: keys.gateway.privateKey,
            peerConfig,
          } satisfies PreparedPairedNodeResourceTunnel;
        }),
      ),
    ),

    get: Effect.fn("sealant.node.get_resource_tunnel")(function* (input) {
      yield* assertOwner(input.nodeId, input.ownerUserId);
      const existing = activeTunnels.get(input.runId);
      if (
        existing === undefined ||
        existing.nodeId !== input.nodeId ||
        existing.ownerUserId !== input.ownerUserId
      ) {
        return yield* new PairedNodeResourceTunnelError({
          code: "not-found",
          message: `No active resource tunnel found for run '${input.runId}' on node '${input.nodeId}'.`,
        });
      }
      return yield* toStatus(existing);
    }),

    listForNode: Effect.fn("sealant.node.list_resource_tunnels")(function* (input) {
      yield* assertOwner(input.nodeId, input.ownerUserId);
      const matching: Array<StoredPairedNodeTunnel> = [];
      for (const record of activeTunnels.values()) {
        if (record.nodeId === input.nodeId && record.ownerUserId === input.ownerUserId) {
          matching.push(record);
        }
      }
      return yield* Effect.forEach(matching, toStatus);
    }),

    close: Effect.fn("sealant.node.close_resource_tunnel")((input) =>
      withRunLock(
        input.runId,
        Effect.gen(function* () {
          yield* assertOwner(input.nodeId, input.ownerUserId);
          const existing = activeTunnels.get(input.runId);
          if (
            existing === undefined ||
            existing.nodeId !== input.nodeId ||
            existing.ownerUserId !== input.ownerUserId
          ) {
            return false;
          }
          activeTunnels.delete(input.runId);
          yield* carrier.release(input.runId);
          if (input.notifyNode !== false && (yield* wssClient.isConnected(input.nodeId))) {
            yield* wssClient
              .callRpc({
                nodeId: input.nodeId,
                ownerUserId: input.ownerUserId,
                timeout: TEARDOWN_RPC_TIMEOUT,
                request: {
                  method: "resource-tunnel.teardown",
                  params: {
                    runId: existing.runId,
                    nodeId: existing.nodeId,
                    streamId: existing.streamId,
                    keyGeneration: existing.keyGeneration,
                  },
                },
              })
              .pipe(Effect.ignore);
          }
          return true;
        }),
      ),
    ),

    revokeNode,
  } satisfies PairedNodeResourceTunnelManagerService);
});

export const layerNoDeps: Layer.Layer<
  PairedNodeResourceTunnelManager,
  never,
  | NodePairingService
  | NodeWssClient
  | ResourceTunnelCarrier
  | CredentialCipher
  | ControlPlaneEventBus
> = Layer.effect(PairedNodeResourceTunnelManager, make);

export const layer: Layer.Layer<
  PairedNodeResourceTunnelManager,
  Config.ConfigError,
  NodePairingService | NodeWssClient | CredentialCipher | ControlPlaneEventBus
> = layerNoDeps.pipe(Layer.provide(ResourceTunnelCarrierLayer.layer));
