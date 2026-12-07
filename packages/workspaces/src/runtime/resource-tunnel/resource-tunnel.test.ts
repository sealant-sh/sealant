import dgram from "node:dgram";
import { EventEmitter } from "node:events";

import { describe, expect, it } from "@effect/vitest";
import { CredentialCipher, CredentialCipherLayer } from "@sealant/credentials";
import { ComputeNodesRepoMemory, ControlPlaneEventBusLayer } from "@sealant/db";
import { ConfigProvider, Effect, Layer, Redacted, Result, Schedule } from "effect";
import { afterEach } from "vitest";

import {
  decodeNodeFrame,
  encodeNodeFrame,
  NODE_WS_CLOSE_REVOKED,
  NodePairingService,
  NodePairingServiceLayer,
  NodeWssHub,
  NodeWssHubLayer,
  type NodeSocket,
} from "../../nodes/index.js";
import * as ResourceTunnelCarrierLayer from "./carrier/layer.js";
import { ResourceTunnelCarrier } from "./carrier/service.js";
import {
  deriveWireGuardPublicKey,
  generateWireGuardKeyPair,
  sealTunnelKeyPairs,
  unsealTunnelKeyPairs,
} from "./crypto.js";
import {
  buildLocalGatewayDockerCreateArgs,
  buildPairedNodeLocalGatewayConfig,
  pairedNodeLocalGatewayName,
} from "./local-gateway.js";
import {
  isIpv4AllowedInReachSubnet,
  RESOURCE_TUNNEL_GATEWAY_IP,
  RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES,
  validateGatewayRelayEndpoint,
  validateReachSubnet,
  validateResourceAliases,
} from "./network-policy.js";
import * as PairedNodeResourceTunnelManagerLayer from "./paired-node/layer.js";
import { PairedNodeResourceTunnelManager } from "./paired-node/service.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn();
});

const startUdpEndpoint = async () => {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const received: Array<{ readonly data: Buffer; readonly port: number }> = [];
  socket.on("message", (data, rinfo) => {
    received.push({ data: Buffer.from(data), port: rinfo.port });
  });
  cleanups.push(() => new Promise<void>((resolve) => socket.close(() => resolve())));
  return { socket, port: socket.address().port, received };
};

class FakeNodeSocket extends EventEmitter implements NodeSocket {
  readyState = 1;
  bufferedAmount = 0;
  readonly sentFrames: Array<Uint8Array> = [];
  readonly closeCodes: Array<number> = [];

  send(data: Uint8Array, cb?: (err?: Error | null) => void): void {
    this.sentFrames.push(new Uint8Array(data));
    cb?.(null);
  }

  ping(): void {}

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeCodes.push(code);
    this.emit("close", code, Buffer.from(reason));
  }

  terminate(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeCodes.push(1006);
    this.emit("close", 1006, Buffer.alloc(0));
  }

  emitFrame(raw: Uint8Array): void {
    this.emit("message", Buffer.from(raw), true);
  }
}

const makeFakeNodeSocket = (): {
  readonly socket: NodeSocket;
  readonly sentFrames: Array<Uint8Array>;
  readonly emitFrame: (raw: Uint8Array) => void;
  readonly closeCodes: Array<number>;
} => {
  const socket = new FakeNodeSocket();
  return {
    socket,
    sentFrames: socket.sentFrames,
    closeCodes: socket.closeCodes,
    emitFrame: (raw) => socket.emitFrame(raw),
  };
};

const until = (predicate: () => boolean) =>
  Effect.promise(async () => {
    const deadline = Date.now() + 5_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("condition not met in time");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });

const carrierTestLayer = ResourceTunnelCarrierLayer.layer.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        SEALANT_BOAT_TUNNEL_RECONNECT_MIN_MS: 20,
        SEALANT_BOAT_TUNNEL_RECONNECT_MAX_MS: 40,
        SEALANT_BOAT_TUNNEL_GONE_ATTEMPTS: 3,
        SEALANT_BOAT_TUNNEL_REPLACED_HOLD_OFF_MS: 200,
        SEALANT_BOAT_TUNNEL_PING_INTERVAL_MS: 20_000,
      }),
    ),
  ),
);

describe("shared WireGuard-over-WSS resource tunnel primitives", () => {
  it.effect("generates, seals, and strictly verifies X25519 WireGuard keypairs", () =>
    Effect.gen(function* () {
      const cipher = yield* CredentialCipher;
      const gateway = generateWireGuardKeyPair();
      const peer = generateWireGuardKeyPair();
      expect(gateway.publicKey).not.toBe(peer.publicKey);
      expect(deriveWireGuardPublicKey(gateway.privateKey)).toBe(gateway.publicKey);
      expect(deriveWireGuardPublicKey(peer.privateKey)).toBe(peer.publicKey);

      const context = { runId: "run_1", nodeId: "node_1", generation: 1 };
      const sealedKeys = yield* sealTunnelKeyPairs({ cipher, context, gateway, peer });
      expect(sealedKeys).not.toContain(Redacted.value(gateway.privateKey));
      expect(sealedKeys).not.toContain(Redacted.value(peer.privateKey));

      const opened = yield* unsealTunnelKeyPairs({
        cipher,
        sealedKeys,
        expectedContext: context,
        expectedGatewayPublicKey: gateway.publicKey,
        expectedPeerPublicKey: peer.publicKey,
      });
      expect(Redacted.value(opened.gateway.privateKey)).toBe(Redacted.value(gateway.privateKey));
      expect(Redacted.value(opened.peer.privateKey)).toBe(Redacted.value(peer.privateKey));

      // Tampered context or swapped public key fails closed with `seal-context-mismatch`.
      const wrongCtx = yield* Effect.result(
        unsealTunnelKeyPairs({
          cipher,
          sealedKeys,
          expectedContext: { ...context, generation: 2 },
          expectedGatewayPublicKey: gateway.publicKey,
          expectedPeerPublicKey: peer.publicKey,
        }),
      );
      expect(Result.isFailure(wrongCtx)).toBe(true);
      if (Result.isFailure(wrongCtx)) expect(wrongCtx.failure.code).toBe("seal-context-mismatch");

      const swappedKey = yield* Effect.result(
        unsealTunnelKeyPairs({
          cipher,
          sealedKeys,
          expectedContext: context,
          expectedGatewayPublicKey: peer.publicKey,
          expectedPeerPublicKey: gateway.publicKey,
        }),
      );
      expect(Result.isFailure(swappedKey)).toBe(true);
      if (Result.isFailure(swappedKey)) {
        expect(swappedKey.failure.code).toBe("seal-context-mismatch");
      }
    }).pipe(
      Effect.provide(
        CredentialCipherLayer.layerFromOptions({
          key: Buffer.alloc(32, 11).toString("base64"),
        }),
      ),
    ),
  );

  it.effect(
    "enforces fail-closed RFC1918 /27 reach subnet policy and blocks loopback, metadata, public, and sibling targets",
    () =>
      Effect.gen(function* () {
        const subnet = yield* validateReachSubnet("10.200.4.32/27");
        expect(subnet.bridgeIp).toBe("10.200.4.33");
        expect(subnet.broadcastIp).toBe("10.200.4.63");

        expect(isIpv4AllowedInReachSubnet("10.200.4.34", subnet)).toBe(true);
        expect(isIpv4AllowedInReachSubnet("10.200.4.62", subnet)).toBe(true);
        // Network, bridge, broadcast, loopback, metadata, tunnel IP, and sibling subnet are refused.
        for (const denied of [
          "10.200.4.32",
          "10.200.4.33",
          "10.200.4.63",
          "10.200.4.66",
          "127.0.0.1",
          "169.254.169.254",
          RESOURCE_TUNNEL_GATEWAY_IP,
          "8.8.8.8",
        ]) {
          expect(isIpv4AllowedInReachSubnet(denied, subnet)).toBe(false);
        }

        for (const badSubnet of [
          "127.0.0.0/27",
          "169.254.169.224/27",
          "100.127.255.252/30",
          "8.8.8.0/27",
          "10.200.4.0/24",
          "10.200.4.33/27",
        ]) {
          const res = yield* Effect.result(validateReachSubnet(badSubnet));
          expect(Result.isFailure(res)).toBe(true);
        }

        expect(yield* validateResourceAliases(["postgres", "redis", "postgres"])).toEqual([
          "postgres",
          "redis",
        ]);
        const badAlias = yield* Effect.result(validateResourceAliases(["pg;rm -rf /"]));
        expect(Result.isFailure(badAlias)).toBe(true);

        const badGateway = yield* Effect.result(
          validateGatewayRelayEndpoint({ host: "127.0.0.1", port: 0 }),
        );
        expect(Result.isFailure(badGateway)).toBe(true);
      }),
  );

  it.effect(
    "builds canonical zero-inbound-port local Docker gateway sidecar config and hardened docker argv",
    () =>
      Effect.gen(function* () {
        const gw = generateWireGuardKeyPair();
        const client = generateWireGuardKeyPair();
        const cfg = yield* buildPairedNodeLocalGatewayConfig({
          runId: "run_local_gw",
          nodeId: "node_pc_1",
          streamId: 1001,
          keyGeneration: 2,
          gatewayPublicKey: gw.publicKey,
          clientPublicKey: client.publicKey,
          clientPrivateKey: client.privateKey,
          reachSubnet: "10.210.1.32/27",
          aliases: ["postgres", "redis"],
        });
        expect(cfg.allowedIps).toEqual(["10.210.1.32/27", `${RESOURCE_TUNNEL_GATEWAY_IP}/32`]);
        expect(cfg.aliases).toEqual(["postgres", "redis"]);

        const argv = yield* buildLocalGatewayDockerCreateArgs({
          nodeId: "node_pc_1",
          runId: "run_local_gw",
          keyGeneration: 2,
          workspaceNetwork: "mend-node-net-1",
          gatewayImage: `sealant/resource-gateway@sha256:${"a".repeat(64)}`,
        });
        expect(argv).toContain(pairedNodeLocalGatewayName("node_pc_1", "run_local_gw"));
        expect(argv).toContain("--read-only");
        expect(argv).toContain("NET_ADMIN");
        expect(argv).toContain("no-new-privileges:true");
        // Strictly zero published host ports (no inbound listener on the PC).
        expect(argv).not.toContain("--publish");
        expect(argv).not.toContain("-p");

        const mutableTag = yield* Effect.result(
          buildLocalGatewayDockerCreateArgs({
            nodeId: "node_pc_1",
            runId: "run_local_gw",
            keyGeneration: 2,
            workspaceNetwork: "mend-node-net-1",
            gatewayImage: "sealant/resource-gateway:latest",
          }),
        );
        expect(Result.isFailure(mutableTag)).toBe(true);
      }),
  );

  it.live("refuses unknown/unpaired node connections before opening any resource tunnel", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const backing = Layer.mergeAll(
          ComputeNodesRepoMemory.layerMemory,
          ControlPlaneEventBusLayer.layerMemory,
        );
        const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backing));

        yield* Effect.gen(function* () {
          const hub = yield* NodeWssHub;
          const unknownSocket = makeFakeNodeSocket();
          yield* Effect.forkScoped(
            hub.attachConnection({
              nodeId: "node_unknown",
              ownerUserId: "usr_alice",
              organizationId: null,
              socket: unknownSocket.socket,
            }),
          );
          yield* until(() => unknownSocket.closeCodes.includes(NODE_WS_CLOSE_REVOKED));
          expect(yield* hub.isConnected("node_unknown")).toBe(false);
        }).pipe(Effect.provide(hubLayer));
      }),
    ),
  );

  it.live(
    "bridges real paired-node datagrams, blocks cross-node/oversized frames, rotates keys, and tears down immediately on 4001 revocation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const backing = Layer.mergeAll(
            ComputeNodesRepoMemory.layerMemory,
            ControlPlaneEventBusLayer.layerMemory,
          );
          const pairingLayer = NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(backing));
          const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backing));
          const clientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(hubLayer));
          const cipherLayer = CredentialCipherLayer.layerFromOptions({
            key: Buffer.alloc(32, 37).toString("base64"),
          });
          const managerLayer = PairedNodeResourceTunnelManagerLayer.layerNoDeps.pipe(
            Layer.provide(
              Layer.mergeAll(pairingLayer, clientLayer, carrierTestLayer, cipherLayer, backing),
            ),
          );
          const envLayer = Layer.mergeAll(
            pairingLayer,
            hubLayer,
            carrierTestLayer,
            managerLayer,
            backing,
          );

          yield* Effect.gen(function* () {
            const hub = yield* NodeWssHub;
            const carrier = yield* ResourceTunnelCarrier;
            const manager = yield* PairedNodeResourceTunnelManager;
            const pairing = yield* NodePairingService;

            const aliceMint = yield* pairing.createPairing({
              ownerUserId: "usr_alice",
              name: "alice-pc",
            });
            const aliceNode = yield* pairing.exchangePairing({ code: aliceMint.code });
            const bobMint = yield* pairing.createPairing({
              ownerUserId: "usr_bob",
              name: "bob-pc",
            });
            const bobNode = yield* pairing.exchangePairing({ code: bobMint.code });

            const aliceSocket = makeFakeNodeSocket();
            const bobSocket = makeFakeNodeSocket();

            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: aliceNode.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: aliceSocket.socket,
              }),
            );
            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: bobNode.node.id,
                ownerUserId: "usr_bob",
                organizationId: null,
                socket: bobSocket.socket,
              }),
            );
            yield* hub
              .isConnected(aliceNode.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );
            yield* hub
              .isConnected(bobNode.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );

            const gateway = yield* Effect.promise(() => startUdpEndpoint());
            const prepared = yield* manager.prepare({
              runId: "run_alice_1",
              nodeId: aliceNode.node.id,
              ownerUserId: "usr_alice",
              reachSubnet: "10.222.1.32/27",
              aliases: ["postgres"],
              gateway: { host: "127.0.0.1", port: gateway.port },
              pushToNode: false,
            });
            expect(prepared.status.attached).toBe(true);
            expect(prepared.status.keyGeneration).toBe(1);
            const streamId = prepared.status.streamId;

            // 1. Alice sends a WireGuard datagram over WSS -> reaches server gateway UDP port.
            aliceSocket.emitFrame(
              encodeNodeFrame({
                kind: "resource-datagram",
                streamId,
                payload: Buffer.from("wg-handshake-init"),
              }),
            );
            yield* until(() => gateway.received.length === 1);
            expect(gateway.received[0]?.data.toString("utf8")).toBe("wg-handshake-init");

            // 2. Bob (wrong node/owner) sending a datagram with the SAME streamId MUST NOT reach Alice's gateway!
            bobSocket.emitFrame(
              encodeNodeFrame({
                kind: "resource-datagram",
                streamId,
                payload: Buffer.from("bob-spoofed-datagram"),
              }),
            );
            // Unknown streamId on Alice's socket MUST NOT reach Alice's gateway!
            aliceSocket.emitFrame(
              encodeNodeFrame({
                kind: "resource-datagram",
                streamId: streamId + 99,
                payload: Buffer.from("wrong-stream"),
              }),
            );
            // Oversized datagram (> 65_535 bytes) MUST be dropped safely!
            aliceSocket.emitFrame(
              encodeNodeFrame({
                kind: "resource-datagram",
                streamId,
                payload: new Uint8Array(RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES + 1),
              }),
            );

            // 3. Gateway responds to carrier's UDP port -> arrives ONLY on Alice's WSS socket (never Bob's).
            const carrierUdpPort = gateway.received[0]?.port ?? 0;
            gateway.socket.send(Buffer.from("wg-handshake-resp"), carrierUdpPort, "127.0.0.1");
            yield* until(() => aliceSocket.sentFrames.length === 1);
            const decodedOut = decodeNodeFrame(aliceSocket.sentFrames[0]!);
            expect(decodedOut.ok).toBe(true);
            if (decodedOut.ok) {
              expect(decodedOut.frame.kind).toBe("resource-datagram");
              expect(decodedOut.frame.streamId).toBe(streamId);
              expect(Buffer.from(decodedOut.frame.payload).toString("utf8")).toBe(
                "wg-handshake-resp",
              );
            }
            expect(bobSocket.sentFrames).toHaveLength(0);
            expect(gateway.received).toHaveLength(1);

            // 4. Cross-owner access to Alice's tunnel is refused fail-closed.
            const bobGet = yield* Effect.result(
              manager.get({
                runId: "run_alice_1",
                nodeId: aliceNode.node.id,
                ownerUserId: "usr_bob",
              }),
            );
            expect(Result.isFailure(bobGet)).toBe(true);

            // 5. Key rotation increments keyGeneration and produces brand-new keys.
            const rotated = yield* manager.rotateKeys({
              runId: "run_alice_1",
              nodeId: aliceNode.node.id,
              ownerUserId: "usr_alice",
              pushToNode: false,
            });
            expect(rotated.status.keyGeneration).toBe(2);
            expect(rotated.status.gatewayPublicKey).not.toBe(prepared.status.gatewayPublicKey);
            expect(rotated.status.clientPublicKey).not.toBe(prepared.status.clientPublicKey);
            expect(rotated.status.rotatedAt).not.toBeNull();

            // 6. Revoking Alice's node (`4001`) immediately tears down the carrier and wipes active tunnels!
            yield* hub.disconnectNode(aliceNode.node.id, NODE_WS_CLOSE_REVOKED, "revoked");
            yield* until(() => aliceSocket.closeCodes.includes(NODE_WS_CLOSE_REVOKED));
            yield* carrier.attached("run_alice_1").pipe(
              Effect.repeat({
                until: (isAttached) => !isAttached,
                schedule: Schedule.spaced("10 millis"),
              }),
              Effect.timeout("5 seconds"),
            );
            expect(yield* carrier.attached("run_alice_1")).toBe(false);
            const afterRevoke = yield* Effect.result(
              manager.get({
                runId: "run_alice_1",
                nodeId: aliceNode.node.id,
                ownerUserId: "usr_alice",
              }),
            );
            expect(Result.isFailure(afterRevoke)).toBe(true);
          }).pipe(Effect.provide(envLayer));
        }),
      ),
  );
});
