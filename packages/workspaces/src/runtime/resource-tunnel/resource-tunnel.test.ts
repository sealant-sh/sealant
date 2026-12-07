import dgram from "node:dgram";
import { EventEmitter } from "node:events";

import { describe, expect, it } from "@effect/vitest";
import { CredentialCipherLayer } from "@sealant/credentials";
import {
  ComputeNodesRepoMemory,
  ComputeNodeTunnelsRepo,
  ComputeNodeTunnelsRepoMemory,
  ControlPlaneEventBusLayer,
  ControlPlaneEventBusTest,
} from "@sealant/db";
import {
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Redacted,
  Result,
  Schedule,
  Schema,
} from "effect";
import { afterEach } from "vitest";

import {
  decodeJsonPayload,
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  NODE_WS_CLOSE_REVOKED,
  NodePairingService,
  NodePairingServiceLayer,
  NodeWssHub,
  NodeWssHubLayer,
  type NodeResourceTunnelChannel,
  type NodeResourceTunnelCloseReason,
  type NodeSocket,
  type NodeWssClientService,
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
  RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES,
  validateGatewayRelayEndpoint,
  validateReachSubnet,
  validateResourceAliases,
} from "./network-policy.js";
import { makePassthroughGatewayController } from "./paired-node/docker-gateway.js";
import * as PairedNodeResourceTunnelManagerLayer from "./paired-node/layer.js";
import {
  PairedNodeGatewayController,
  PairedNodeResourceTunnelManager,
} from "./paired-node/service.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn();
});

const openUdpGateway = async () => {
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

const makeFakeNodeSocket = () => {
  const socket = new FakeNodeSocket();
  return {
    socket,
    sentFrames: socket.sentFrames,
    closeCodes: socket.closeCodes,
    emitFrame: (raw: Uint8Array) => socket.emitFrame(raw),
  };
};

const until = (predicate: () => boolean) =>
  Effect.promise(async () => {
    const deadline = Date.now() + 5_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("condition not met in time");
      await new Promise((r) => setTimeout(r, 10));
    }
  });

const decodeTestRpcRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    method: Schema.String,
    params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);

const strField = (record: Readonly<Record<string, unknown>> | undefined, key: string): string => {
  const value = record?.[key];
  return typeof value === "string" ? value : "";
};

const fastCarrierConfig = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    SEALANT_BOAT_TUNNEL_RECONNECT_MIN_MS: 20,
    SEALANT_BOAT_TUNNEL_RECONNECT_MAX_MS: 40,
    SEALANT_BOAT_TUNNEL_GONE_ATTEMPTS: 3,
    SEALANT_BOAT_TUNNEL_REPLACED_HOLD_OFF_MS: 300_000,
    SEALANT_BOAT_TUNNEL_PING_INTERVAL_MS: 20_000,
  }),
);

describe("shared WireGuard-over-WSS resource tunnel primitives", () => {
  it.effect(
    "generates, derives, seals, and verifies X25519 tunnel keypairs with strict context",
    () =>
      Effect.gen(function* () {
        const cipherLayer = CredentialCipherLayer.layerFromOptions({
          key: Buffer.alloc(32, 7).toString("base64"),
        });
        const cipher = yield* Effect.provide(
          (yield* Effect.promise(() => import("@sealant/credentials"))).CredentialCipher,
          cipherLayer,
        );
        const gateway = generateWireGuardKeyPair();
        const peer = generateWireGuardKeyPair();

        expect(deriveWireGuardPublicKey(gateway.privateKey)).toBe(gateway.publicKey);
        expect(deriveWireGuardPublicKey(peer.privateKey)).toBe(peer.publicKey);

        const context = { runId: "run_1", nodeId: "node_1", keyGeneration: 1 };
        const sealed = yield* sealTunnelKeyPairs({ cipher, context, gateway, peer });
        expect(sealed).not.toContain(Redacted.value(gateway.privateKey));
        expect(sealed).not.toContain(Redacted.value(peer.privateKey));

        const opened = yield* unsealTunnelKeyPairs({
          cipher,
          sealedKeys: sealed,
          expectedContext: context,
          expectedGatewayPublicKey: gateway.publicKey,
          expectedPeerPublicKey: peer.publicKey,
        });
        expect(Redacted.value(opened.gateway.privateKey)).toBe(Redacted.value(gateway.privateKey));
        expect(Redacted.value(opened.peer.privateKey)).toBe(Redacted.value(peer.privateKey));

        const wrongContext = yield* Effect.result(
          unsealTunnelKeyPairs({
            cipher,
            sealedKeys: sealed,
            expectedContext: { runId: "run_1", nodeId: "node_2", keyGeneration: 1 },
            expectedGatewayPublicKey: gateway.publicKey,
            expectedPeerPublicKey: peer.publicKey,
          }),
        );
        expect(Result.isFailure(wrongContext)).toBe(true);
      }),
  );

  it.effect(
    "validates all three RFC1918 /27 ranges (10.x, 172.16-31.x, 192.168.x) and rejects forbidden targets",
    () =>
      Effect.gen(function* () {
        // 10.0.0.0/8
        const subnet10 = yield* validateReachSubnet("10.220.4.32/27");
        expect(subnet10.cidr).toBe("10.220.4.32/27");
        expect(subnet10.bridgeIp).toBe("10.220.4.33");
        expect(subnet10.broadcastIp).toBe("10.220.4.63");
        expect(isIpv4AllowedInReachSubnet("10.220.4.34", subnet10)).toBe(true);
        expect(isIpv4AllowedInReachSubnet("10.220.4.62", subnet10)).toBe(true);
        expect(isIpv4AllowedInReachSubnet("10.220.4.32", subnet10)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("10.220.4.33", subnet10)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("10.220.4.63", subnet10)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("10.220.4.65", subnet10)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("127.0.0.1", subnet10)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("169.254.169.254", subnet10)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("100.127.255.253", subnet10)).toBe(false);

        // 172.16.0.0/12 (exercises high-bit signedness fix `>>> 0`!)
        const subnet172Low = yield* validateReachSubnet("172.16.0.32/27");
        expect(subnet172Low.cidr).toBe("172.16.0.32/27");
        expect(isIpv4AllowedInReachSubnet("172.16.0.34", subnet172Low)).toBe(true);
        expect(isIpv4AllowedInReachSubnet("172.16.0.62", subnet172Low)).toBe(true);
        expect(isIpv4AllowedInReachSubnet("172.16.0.32", subnet172Low)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("172.16.0.33", subnet172Low)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("172.16.0.63", subnet172Low)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("172.16.0.65", subnet172Low)).toBe(false);

        const subnet172High = yield* validateReachSubnet("172.31.255.224/27");
        expect(subnet172High.cidr).toBe("172.31.255.224/27");
        expect(isIpv4AllowedInReachSubnet("172.31.255.226", subnet172High)).toBe(true);
        expect(isIpv4AllowedInReachSubnet("172.31.255.254", subnet172High)).toBe(true);
        expect(isIpv4AllowedInReachSubnet("172.31.255.255", subnet172High)).toBe(false);

        // 192.168.0.0/16 (exercises high-bit signedness fix `>>> 0`!)
        const subnet192 = yield* validateReachSubnet("192.168.4.64/27");
        expect(subnet192.cidr).toBe("192.168.4.64/27");
        expect(isIpv4AllowedInReachSubnet("192.168.4.66", subnet192)).toBe(true);
        expect(isIpv4AllowedInReachSubnet("192.168.4.94", subnet192)).toBe(true);
        expect(isIpv4AllowedInReachSubnet("192.168.4.64", subnet192)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("192.168.4.65", subnet192)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("192.168.4.95", subnet192)).toBe(false);
        expect(isIpv4AllowedInReachSubnet("192.168.4.97", subnet192)).toBe(false);

        const forbidden = [
          "127.0.0.0/27",
          "169.254.169.224/27",
          "100.127.255.224/27",
          "100.64.0.0/27",
          "172.15.0.0/27",
          "172.32.0.0/27",
          "192.167.0.0/27",
          "192.169.0.0/27",
          "8.8.8.0/27",
          "224.0.0.0/27",
          "10.220.4.33/27",
          "10.220.4.0/24",
          "172.16.0.33/27",
          "192.168.4.65/27",
        ];
        for (const bad of forbidden) {
          const res = yield* Effect.result(validateReachSubnet(bad));
          expect(Result.isFailure(res), `expected ${bad} to be rejected`).toBe(true);
        }

        expect(yield* validateResourceAliases(["postgres", "redis", "postgres"])).toEqual([
          "postgres",
          "redis",
        ]);
        expect(Result.isFailure(yield* Effect.result(validateResourceAliases(["bad host"])))).toBe(
          true,
        );
        expect(
          Result.isFailure(
            yield* Effect.result(validateGatewayRelayEndpoint({ host: "bad host", port: 51820 })),
          ),
        ).toBe(true);
      }),
  );

  it.effect(
    "builds hardened PC-side Docker gateway sidecar args (zero --publish, rejects bare/flag images, terminates options with --)",
    () =>
      Effect.gen(function* () {
        const gw = generateWireGuardKeyPair();
        const client = generateWireGuardKeyPair();
        const config = yield* buildPairedNodeLocalGatewayConfig({
          runId: "run_local_1",
          nodeId: "node_1",
          streamId: 1001,
          keyGeneration: 1,
          gatewayPublicKey: gw.publicKey,
          clientPublicKey: client.publicKey,
          clientPrivateKey: client.privateKey,
          reachSubnet: "192.168.12.32/27",
          aliases: ["postgres", "cache"],
        });
        expect(config.allowedIps).toEqual(["192.168.12.32/27", "100.127.255.253/32"]);
        expect(pairedNodeLocalGatewayName("node_1", "run_local_1")).toMatch(
          /^mend-node-rtgw-[a-f0-9]{24}$/,
        );

        const digest = `ghcr.io/sealant-sh/tunnel-gw@sha256:${"a".repeat(64)}`;
        const args = yield* buildLocalGatewayDockerCreateArgs({
          nodeId: "node_1",
          runId: "run_local_1",
          keyGeneration: 1,
          workspaceNetwork: "mend-ws-run_local_1",
          gatewayImage: digest,
        });
        expect(args).not.toContain("--publish");
        expect(args).not.toContain("-p");
        expect(args).toContain("--read-only");
        expect(args).toContain("NET_ADMIN");
        expect(args).toContain("no-new-privileges:true");
        expect(args.slice(-2)).toEqual(["--", digest]);

        for (const badImage of [
          "ghcr.io/sealant-sh/tunnel-gw:latest",
          `sha256:${"a".repeat(64)}`,
          `--privileged@sha256:${"a".repeat(64)}`,
        ]) {
          expect(
            Result.isFailure(
              yield* Effect.result(
                buildLocalGatewayDockerCreateArgs({
                  nodeId: "node_1",
                  runId: "run_local_1",
                  keyGeneration: 1,
                  workspaceNetwork: "mend-ws-run_local_1",
                  gatewayImage: badImage,
                }),
              ),
            ),
            `expected ${badImage} to be rejected`,
          ).toBe(true);
        }
      }),
  );

  it.live(
    "sanitizes configure RPC errors (no key leak), rolls back cancelled prepare, stages idempotent rotations, and reconciles offline teardown + resync",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const gatewayUdp = yield* Effect.promise(() => openUdpGateway());
          const gatewayEvents: Array<string> = [];
          const backing = Layer.mergeAll(
            ComputeNodesRepoMemory.layerMemory,
            ComputeNodeTunnelsRepoMemory.layer,
            ControlPlaneEventBusLayer.layerMemory,
          );
          const pairingLayer = NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(backing));
          const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backing));
          const clientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(hubLayer));
          const cipherLayer = CredentialCipherLayer.layerFromOptions({
            key: Buffer.alloc(32, 13).toString("base64"),
          });
          const carrierLayer = ResourceTunnelCarrierLayer.layer.pipe(
            Layer.provide(fastCarrierConfig),
          );
          const gatewayLayer = Layer.succeed(
            PairedNodeGatewayController,
            makePassthroughGatewayController({
              onEnsure: (input) =>
                Effect.sync(() => {
                  gatewayEvents.push(
                    `ensure:${input.runId}:gen${String(input.keyGeneration)}:${input.gatewayPublicKey.slice(0, 6)}`,
                  );
                }),
              onRemove: (input) =>
                Effect.sync(() => {
                  gatewayEvents.push(`remove:${input.runId}`);
                }),
            }),
          );
          const managerLayer = PairedNodeResourceTunnelManagerLayer.layerNoDeps.pipe(
            Layer.provide(
              Layer.mergeAll(
                backing,
                pairingLayer,
                clientLayer,
                carrierLayer,
                gatewayLayer,
                cipherLayer,
              ),
            ),
          );
          const envLayer = Layer.mergeAll(
            backing,
            pairingLayer,
            hubLayer,
            carrierLayer,
            managerLayer,
          );

          yield* Effect.gen(function* () {
            const hub = yield* NodeWssHub;
            const carrier = yield* ResourceTunnelCarrier;
            const manager = yield* PairedNodeResourceTunnelManager;
            const pairing = yield* NodePairingService;
            const tunnelsRepo = yield* ComputeNodeTunnelsRepo;
            const busTest = yield* ControlPlaneEventBusTest;

            const aliceMint = yield* pairing.createPairing({
              ownerUserId: "usr_alice",
              name: "alice-pc",
            });
            const aliceNode = yield* pairing.exchangePairing({ code: aliceMint.code });

            let rpcMode: "ack" | "echo-secret-error" | "hang" | "fail-once" = "echo-secret-error";
            const seenTeardowns: Array<string> = [];
            let leakedCandidate = "";

            const attachAlice = () => {
              const fake = makeFakeNodeSocket();
              const origSend = fake.socket.send.bind(fake.socket);
              fake.socket.send = (data, cb) => {
                origSend(data, cb);
                const decoded = decodeNodeFrame(data);
                if (!decoded.ok || decoded.frame.kind !== "rpc-request") return;
                const decodedReq = decodeTestRpcRequest(decodeJsonPayload(decoded.frame.payload));
                if (Option.isNone(decodedReq)) return;
                const req = decodedReq.value;
                if (req.method === "resource-tunnel.configure") {
                  if (rpcMode === "echo-secret-error") {
                    const secret = strField(req.params, "clientPrivateKey");
                    leakedCandidate = secret;
                    fake.emitFrame(
                      encodeNodeFrame({
                        kind: "rpc-response",
                        streamId: decoded.frame.streamId,
                        payload: encodeJsonPayload({
                          ok: false,
                          code: "wg_failed",
                          message: `wg set failed for private key ${secret}`,
                        }),
                      }),
                    );
                    return;
                  }
                  if (rpcMode === "hang") {
                    return;
                  }
                  if (rpcMode === "fail-once") {
                    rpcMode = "ack";
                    fake.emitFrame(
                      encodeNodeFrame({
                        kind: "rpc-response",
                        streamId: decoded.frame.streamId,
                        payload: encodeJsonPayload({
                          ok: false,
                          code: "transient",
                          message: "lost ack",
                        }),
                      }),
                    );
                    return;
                  }
                  fake.emitFrame(
                    encodeNodeFrame({
                      kind: "rpc-response",
                      streamId: decoded.frame.streamId,
                      payload: encodeJsonPayload({
                        ok: true,
                        result: {
                          accepted: true,
                          runId: req.params?.["runId"],
                          streamId: req.params?.["streamId"],
                          keyGeneration: req.params?.["keyGeneration"],
                        },
                      }),
                    }),
                  );
                } else if (req.method === "resource-tunnel.teardown") {
                  seenTeardowns.push(strField(req.params, "runId"));
                  fake.emitFrame(
                    encodeNodeFrame({
                      kind: "rpc-response",
                      streamId: decoded.frame.streamId,
                      payload: encodeJsonPayload({
                        ok: true,
                        result: {
                          tornDown: true,
                          runId: req.params?.["runId"],
                          streamId: req.params?.["streamId"],
                        },
                      }),
                    }),
                  );
                }
              };
              return fake;
            };

            const sock1 = attachAlice();
            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: aliceNode.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: sock1.socket,
              }),
            );
            yield* hub
              .isConnected(aliceNode.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );

            // 1. Key-leak sanitization: hostile node echoes clientPrivateKey in RPC error ->
            //    manager fails with fixed safe message and rolls back gateway/carrier/DB row.
            const leakAttempt = yield* Effect.result(
              manager.prepare({
                runId: "run_leak",
                nodeId: aliceNode.node.id,
                ownerUserId: "usr_alice",
                reachSubnet: "172.16.2.32/27",
                aliases: ["postgres"],
                gateway: { host: "127.0.0.1", port: gatewayUdp.port },
              }),
            );
            expect(Result.isFailure(leakAttempt)).toBe(true);
            expect(leakedCandidate.length).toBeGreaterThan(20);
            if (Result.isFailure(leakAttempt)) {
              expect(leakAttempt.failure.message).not.toContain(leakedCandidate);
              expect(leakAttempt.failure.code).toBe("configure-failed");
            }
            expect((yield* tunnelsRepo.getByRunId("run_leak"))?.state).toBe("closed");
            expect(gatewayEvents).toContain("remove:run_leak");

            // 2. Cancelled `prepare` rolls back carrier, gateway, and DB row durably via Effect.onExit.
            rpcMode = "hang";
            const hangingFiber = yield* Effect.forkChild(
              manager.prepare({
                runId: "run_cancel",
                nodeId: aliceNode.node.id,
                ownerUserId: "usr_alice",
                reachSubnet: "172.16.3.32/27",
                aliases: ["postgres"],
                gateway: { host: "127.0.0.1", port: gatewayUdp.port },
              }),
            );
            yield* until(() => gatewayEvents.some((e) => e.startsWith("ensure:run_cancel:")));
            yield* Fiber.interrupt(hangingFiber);
            expect((yield* tunnelsRepo.getByRunId("run_cancel"))?.state).toBe("closed");
            expect(yield* carrier.attached("run_cancel")).toBe(false);
            expect(gatewayEvents).toContain("remove:run_cancel");

            // 3. Normal prepare + idempotent `rotateKeys` retry after lost PC ack!
            rpcMode = "ack";
            const prepared = yield* manager.prepare({
              runId: "run_rot",
              nodeId: aliceNode.node.id,
              ownerUserId: "usr_alice",
              reachSubnet: "192.168.8.32/27",
              aliases: ["postgres"],
              gateway: { host: "127.0.0.1", port: gatewayUdp.port },
            });
            expect(prepared.status.keyGeneration).toBe(1);

            rpcMode = "fail-once";
            const firstRotate = yield* Effect.result(
              manager.rotateKeys({
                runId: "run_rot",
                nodeId: aliceNode.node.id,
                ownerUserId: "usr_alice",
              }),
            );
            expect(Result.isFailure(firstRotate)).toBe(true);
            const rowWithPending = yield* tunnelsRepo.getByRunId("run_rot");
            expect(rowWithPending?.keyGeneration).toBe(1);
            expect(rowWithPending?.pendingKeyGeneration).toBe(2);
            const stagedGwPub = rowWithPending?.pendingGatewayPublicKey;

            // Retrying rotateKeys reuses the EXACT staged keypair and commits gen 2!
            const secondRotate = yield* manager.rotateKeys({
              runId: "run_rot",
              nodeId: aliceNode.node.id,
              ownerUserId: "usr_alice",
            });
            expect(secondRotate.keyGeneration).toBe(2);
            expect(secondRotate.gatewayPublicKey).toBe(stagedGwPub);
            expect((yield* tunnelsRepo.getByRunId("run_rot"))?.pendingKeyGeneration).toBeNull();

            // 4. Offline `close` retains `teardown_pending`, then converges on reconnect + bus event!
            sock1.socket.close(1001, "going offline");
            yield* hub
              .isConnected(aliceNode.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => !ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );
            const closedWhileOffline = yield* manager.close({
              runId: "run_rot",
              nodeId: aliceNode.node.id,
              ownerUserId: "usr_alice",
            });
            expect(closedWhileOffline).toEqual({ closed: false, pending: true });
            expect((yield* tunnelsRepo.getByRunId("run_rot"))?.state).toBe("teardown_pending");
            expect(gatewayEvents).toContain("remove:run_rot");

            // Node reconnects and control-plane event bus delivers `resync` -> teardown completes!
            const sock2 = attachAlice();
            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: aliceNode.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: sock2.socket,
              }),
            );
            yield* hub
              .isConnected(aliceNode.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );
            yield* busTest.publish({ type: "resync", reason: "lagged" });
            yield* until(() => seenTeardowns.includes("run_rot"));
            yield* until(() => false).pipe(Effect.timeout("20 millis"), Effect.ignore);
            expect((yield* tunnelsRepo.getByRunId("run_rot"))?.state).toBe("closed");
          }).pipe(Effect.provide(envLayer));
        }),
      ),
  );

  it.live(
    "carrier propagates UDP connect errors, re-attaches on pump failure, and retries promptly on paired-node 1012 replacement",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const gatewayUdp = yield* Effect.promise(() => openUdpGateway());
          const carrierLayer = ResourceTunnelCarrierLayer.layer.pipe(
            Layer.provide(fastCarrierConfig),
          );

          yield* Effect.gen(function* () {
            const carrier = yield* ResourceTunnelCarrier;

            // 1. UDP connect failure (unresolvable host) settles without crashing and stays unattached.
            let openAttempts = 0;
            const makeFakeClient = (
              onOpen: (
                attempt: number,
              ) => Effect.Effect<NodeResourceTunnelChannel, never, import("effect").Scope.Scope>,
            ): NodeWssClientService => ({
              isConnected: () => Effect.succeed(true),
              connectionInfo: () => Effect.succeed(undefined),
              callRpc: () => Effect.die("unused"),
              openStream: () => Effect.die("unused"),
              reserveResourceTunnelStreamId: () => Effect.succeed(1),
              subscribeEvents: () => Effect.void,
              openResourceTunnel: () => {
                openAttempts += 1;
                return onOpen(openAttempts);
              },
            });

            yield* carrier.ensure({
              kind: "paired-node",
              runId: "run_bad_udp",
              nodeId: "node_1",
              ownerUserId: "usr_alice",
              streamId: 10,
              gateway: { host: "nonexistent.invalid", port: 51820 },
              client: makeFakeClient(() => Effect.die("should not open before UDP binds")),
            });
            yield* carrier.settled("run_bad_udp").pipe(Effect.timeout("3 seconds"));
            expect(yield* carrier.attached("run_bad_udp")).toBe(false);
            yield* carrier.release("run_bad_udp");

            // 2. Paired-node "replaced" (1012) retries promptly within reconnectMinMs (~20ms),
            //    NOT waiting Boat's 300s `replacedHoldOffMs`, AND pump death triggers re-attach!
            const openTimestamps: Array<number> = [];
            const client = makeFakeClient((attempt) =>
              Effect.gen(function* () {
                openTimestamps.push(Date.now());
                const incoming = yield* Queue.dropping<Uint8Array, import("effect").Cause.Done>(16);
                const closed = yield* Deferred.make<NodeResourceTunnelCloseReason>();
                if (attempt === 1) {
                  // Simulate replacement (1012) immediately.
                  setTimeout(() => {
                    Deferred.doneUnsafe(closed, Exit.succeed("replaced" as const));
                    Queue.endUnsafe(incoming);
                  }, 15);
                } else if (attempt === 2) {
                  // Simulate inbound pump death (queue ended WITHOUT resolving `closed`!).
                  setTimeout(() => {
                    Queue.endUnsafe(incoming);
                  }, 15);
                }
                return {
                  nodeId: "node_1",
                  ownerUserId: "usr_alice",
                  streamId: 20,
                  incoming,
                  closed,
                  send: () => Effect.void,
                  close: () =>
                    Effect.sync(() => {
                      Queue.endUnsafe(incoming);
                    }),
                };
              }),
            );

            yield* carrier.ensure({
              kind: "paired-node",
              runId: "run_recover_carrier",
              nodeId: "node_1",
              ownerUserId: "usr_alice",
              streamId: 20,
              gateway: { host: "127.0.0.1", port: gatewayUdp.port },
              client,
            });
            // Must reach attempt 3 well under 2 seconds (proving BOTH fast 1012 retry AND pump-death recovery!).
            yield* until(() => openTimestamps.length >= 3);
            expect(openTimestamps[1]! - openTimestamps[0]!).toBeLessThan(2_000);
            expect(openTimestamps[2]! - openTimestamps[1]!).toBeLessThan(2_000);
            expect(yield* carrier.attached("run_recover_carrier")).toBe(true);
            yield* carrier.release("run_recover_carrier");
          }).pipe(Effect.provide(carrierLayer));
        }),
      ),
  );

  it.live(
    "respects 65_535-byte max datagram cap and tears down immediately on 4001 revocation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const gatewayUdp = yield* Effect.promise(() => openUdpGateway());
          const backing = Layer.mergeAll(
            ComputeNodesRepoMemory.layerMemory,
            ComputeNodeTunnelsRepoMemory.layer,
            ControlPlaneEventBusLayer.layerMemory,
          );
          const pairingLayer = NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(backing));
          const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backing));
          const clientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(hubLayer));
          const cipherLayer = CredentialCipherLayer.layerFromOptions({
            key: Buffer.alloc(32, 17).toString("base64"),
          });
          const carrierLayer = ResourceTunnelCarrierLayer.layer.pipe(
            Layer.provide(fastCarrierConfig),
          );
          const gatewayLayer = Layer.succeed(
            PairedNodeGatewayController,
            makePassthroughGatewayController(),
          );
          const managerLayer = PairedNodeResourceTunnelManagerLayer.layerNoDeps.pipe(
            Layer.provide(
              Layer.mergeAll(
                backing,
                pairingLayer,
                clientLayer,
                carrierLayer,
                gatewayLayer,
                cipherLayer,
              ),
            ),
          );
          const envLayer = Layer.mergeAll(
            backing,
            pairingLayer,
            hubLayer,
            carrierLayer,
            managerLayer,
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
            const aliceSocket = makeFakeNodeSocket();

            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: aliceNode.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: aliceSocket.socket,
              }),
            );
            yield* hub
              .isConnected(aliceNode.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );

            const prepared = yield* manager.prepare({
              runId: "run_alice_rev",
              nodeId: aliceNode.node.id,
              ownerUserId: "usr_alice",
              reachSubnet: "10.220.4.32/27",
              aliases: ["postgres"],
              gateway: { host: "127.0.0.1", port: gatewayUdp.port },
              pushToNode: false,
            });
            expect(prepared.status.attached).toBe(true);

            // Oversized datagram (> 65_535 bytes) dropped; valid datagram delivered.
            aliceSocket.emitFrame(
              encodeNodeFrame({
                kind: "resource-datagram",
                streamId: prepared.status.streamId,
                payload: new Uint8Array(RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES + 100),
              }),
            );
            aliceSocket.emitFrame(
              encodeNodeFrame({
                kind: "resource-datagram",
                streamId: prepared.status.streamId,
                payload: Buffer.from("valid-wg-datagram"),
              }),
            );
            yield* until(() => gatewayUdp.received.length >= 1);
            expect(gatewayUdp.received.map((r) => r.data.toString("utf8"))).toEqual([
              "valid-wg-datagram",
            ]);

            // 4001 revocation tears down WSS and carrier immediately.
            yield* hub.disconnectNode(aliceNode.node.id, NODE_WS_CLOSE_REVOKED, "revoked");
            expect(aliceSocket.closeCodes).toContain(NODE_WS_CLOSE_REVOKED);
            yield* carrier
              .attached("run_alice_rev")
              .pipe(
                Effect.repeat({ until: (ok) => !ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout(Duration.seconds(3)),
              );
            expect(yield* carrier.attached("run_alice_rev")).toBe(false);
          }).pipe(Effect.provide(envLayer));
        }),
      ),
  );
});
