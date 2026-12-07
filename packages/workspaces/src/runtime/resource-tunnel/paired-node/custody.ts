import type { CredentialCipherService } from "@sealant/credentials";
import type { ComputeNodeTunnel } from "@sealant/db";
import { Effect, Semaphore } from "effect";

import {
  generateWireGuardKeyPair,
  sealTunnelKeyPairs,
  unsealTunnelKeyPairs,
  type WireGuardKeyPair,
} from "../crypto.js";
import {
  RESOURCE_TUNNEL_CIDR,
  RESOURCE_TUNNEL_CLIENT_IP,
  RESOURCE_TUNNEL_DNS_IP,
  RESOURCE_TUNNEL_GATEWAY_IP,
  RESOURCE_TUNNEL_MTU,
} from "../network-policy.js";
import { PairedNodeResourceTunnelError, type PairedNodeResourceTunnelStatus } from "./service.js";

export interface TunnelSealContextInput {
  readonly runId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly reservationId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly reachSubnet: string;
  readonly gatewayPublicKey: string;
  readonly clientPublicKey: string;
}

export const buildTunnelSealContext = (input: TunnelSealContextInput) => ({
  format: "sealant-paired-node-tunnel-keys-v1",
  runId: input.runId,
  nodeId: input.nodeId,
  ownerUserId: input.ownerUserId,
  reservationId: input.reservationId,
  streamId: input.streamId,
  keyGeneration: input.keyGeneration,
  reachSubnet: input.reachSubnet,
  gatewayPublicKey: input.gatewayPublicKey,
  clientPublicKey: input.clientPublicKey,
});

export const generateAndSealTunnelKeys = (input: {
  readonly cipher: CredentialCipherService;
  readonly runId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly reservationId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly reachSubnet: string;
}): Effect.Effect<
  {
    readonly gateway: WireGuardKeyPair;
    readonly peer: WireGuardKeyPair;
    readonly sealedKeys: string;
  },
  PairedNodeResourceTunnelError
> =>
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
    const context = buildTunnelSealContext({
      runId: input.runId,
      nodeId: input.nodeId,
      ownerUserId: input.ownerUserId,
      reservationId: input.reservationId,
      streamId: input.streamId,
      keyGeneration: input.keyGeneration,
      reachSubnet: input.reachSubnet,
      gatewayPublicKey: keys.gateway.publicKey,
      clientPublicKey: keys.peer.publicKey,
    });
    const sealedKeys = yield* sealTunnelKeyPairs({
      cipher: input.cipher,
      context,
      gateway: keys.gateway,
      peer: keys.peer,
    }).pipe(
      Effect.mapError(
        () =>
          new PairedNodeResourceTunnelError({
            code: "key-custody-failed",
            message: "Failed to seal WireGuard tunnel keypairs.",
          }),
      ),
    );
    // Verify round-trip unsealing before storing or returning any key material.
    yield* unsealTunnelKeyPairs({
      cipher: input.cipher,
      sealedKeys,
      expectedContext: context,
      expectedGatewayPublicKey: keys.gateway.publicKey,
      expectedPeerPublicKey: keys.peer.publicKey,
    }).pipe(
      Effect.mapError(
        () =>
          new PairedNodeResourceTunnelError({
            code: "key-custody-failed",
            message: "Failed to verify sealed WireGuard tunnel keypairs.",
          }),
      ),
    );
    return { gateway: keys.gateway, peer: keys.peer, sealedKeys };
  });

export const unsealTunnelRowKeys = (input: {
  readonly cipher: CredentialCipherService;
  readonly row: ComputeNodeTunnel;
  readonly pending?: boolean;
}): Effect.Effect<
  {
    readonly keyGeneration: number;
    readonly gateway: WireGuardKeyPair;
    readonly peer: WireGuardKeyPair;
  },
  PairedNodeResourceTunnelError
> =>
  Effect.gen(function* () {
    const usePending = input.pending === true;
    const keyGeneration = usePending ? input.row.pendingKeyGeneration : input.row.keyGeneration;
    const gatewayPublicKey = usePending
      ? input.row.pendingGatewayPublicKey
      : input.row.gatewayPublicKey;
    const clientPublicKey = usePending
      ? input.row.pendingClientPublicKey
      : input.row.clientPublicKey;
    const sealedKeys = usePending ? input.row.pendingSealedKeys : input.row.sealedKeys;
    if (
      keyGeneration === null ||
      gatewayPublicKey === null ||
      clientPublicKey === null ||
      sealedKeys === null
    ) {
      return yield* new PairedNodeResourceTunnelError({
        code: "key-custody-failed",
        message: "Requested WireGuard tunnel key generation is unavailable.",
      });
    }
    const opened = yield* unsealTunnelKeyPairs({
      cipher: input.cipher,
      sealedKeys,
      expectedContext: buildTunnelSealContext({
        runId: input.row.runId,
        nodeId: input.row.nodeId,
        ownerUserId: input.row.ownerUserId,
        reservationId: input.row.reservationId,
        streamId: input.row.streamId,
        keyGeneration,
        reachSubnet: input.row.reachSubnet,
        gatewayPublicKey,
        clientPublicKey,
      }),
      expectedGatewayPublicKey: gatewayPublicKey,
      expectedPeerPublicKey: clientPublicKey,
    }).pipe(
      Effect.mapError(
        () =>
          new PairedNodeResourceTunnelError({
            code: "key-custody-failed",
            message: "Failed to unseal WireGuard tunnel keypairs.",
          }),
      ),
    );
    return { keyGeneration, gateway: opened.gateway, peer: opened.peer };
  });

export const tunnelRowToStatus = (
  row: ComputeNodeTunnel,
  attached: boolean,
): PairedNodeResourceTunnelStatus => ({
  runId: row.runId,
  nodeId: row.nodeId,
  ownerUserId: row.ownerUserId,
  streamId: row.streamId,
  keyGeneration: row.keyGeneration,
  reachSubnet: row.reachSubnet,
  aliases: row.aliasesJson,
  gatewayPublicKey: row.gatewayPublicKey,
  clientPublicKey: row.clientPublicKey,
  tunnelCidr: RESOURCE_TUNNEL_CIDR,
  gatewayIp: RESOURCE_TUNNEL_GATEWAY_IP,
  clientIp: RESOURCE_TUNNEL_CLIENT_IP,
  dnsIp: RESOURCE_TUNNEL_DNS_IP,
  mtu: RESOURCE_TUNNEL_MTU,
  attached,
  createdAt: row.createdAt,
  rotatedAt: row.rotatedAt,
});

/** Per-key mutual exclusion map that retires idle lock entries automatically. */
export const makeKeyedLock = () => {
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

/**
 * Tracks per-node revocation epochs across in-flight prepare/rotate operations and retires each
 * node's entry as soon as its last in-flight operation completes (zero unbounded map growth).
 */
export const makeRevocationTracker = () => {
  const entries = new Map<string, { epoch: number; active: number }>();

  const bump = (nodeId: string): void => {
    const entry = entries.get(nodeId);
    if (entry !== undefined) {
      entry.epoch += 1;
    }
  };

  const track = <A, E, R>(
    nodeId: string,
    run: (wasRevoked: () => boolean) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      let entry = entries.get(nodeId);
      if (entry === undefined) {
        entry = { epoch: 0, active: 0 };
        entries.set(nodeId, entry);
      }
      const startEpoch = entry.epoch;
      entry.active += 1;
      const tracked = entry;
      return run(() => tracked.epoch !== startEpoch).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            tracked.active -= 1;
            if (tracked.active === 0 && entries.get(nodeId) === tracked) {
              entries.delete(nodeId);
            }
          }),
        ),
      );
    });

  return { bump, track } as const;
};
