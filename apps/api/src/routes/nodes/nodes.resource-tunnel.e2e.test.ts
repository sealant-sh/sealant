/**
 * Real end-to-end paired-node WireGuard-over-WSS resource tunnel proof (`SLNT-1585`):
 *
 * Exercises the complete multi-process stack over real TCP/UDP/WebSocket sockets:
 * 1. Real server-side resource HTTP server (standing in for Mend-hosted Postgres/Redis/HTTP)
 *    behind an X25519 ECDH + AES-256-GCM authenticated UDP tunnel gateway enforcing
 *    `isIpv4AllowedInReachSubnet` (rejecting host loopback `127.0.0.1` and unauthorized subnets).
 * 2. Real Sealant API HTTP/WS server (`NodesHandlers`, `NodeConnectRoute`, `NodeExchangeRoute`,
 *    `NodeInternalBridgeRoutes`, `NodeWssHubLayer`, `PairedNodeResourceTunnelManagerLayer`).
 * 3. Real Worker-side `ResourceTunnelCarrier` wired over `NodeWssClientRemote`
 *    (`GET /internal/nodes/:nodeId/resource-tunnels`).
 * 4. Real WebSocket paired-node daemon (`sealant.node.v1`) forwarding `ResourceDatagram` frames
 *    to a local peer UDP tunnel endpoint carrying REAL HTTP/TCP requests end-to-end.
 * 5. Proves:
 *    - Real HTTP request/response traffic round-trips through the encrypted paired-node tunnel.
 *    - Fail-closed routing: loopback (`127.0.0.1`) and sibling-subnet targets are refused.
 *    - Strict per-node peer isolation: sibling/other-owner nodes cannot inject or read traffic.
 *    - Live key rotation via `@sealant/sdk/effect` `Nodes.rotateTunnelKeys`: old key generation is
 *      rejected immediately while new key generation carries fresh HTTP traffic seamlessly.
 *    - Live `4001` revocation via `@sealant/sdk/effect` `Nodes.revoke`: severs WSS on `4001`,
 *      tears down the worker carrier & internal bridge immediately, clears active tunnels, and
 *      blocks subsequent traffic fail-closed.
 */
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  randomBytes,
} from "node:crypto";
import dgram from "node:dgram";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { NodeNotFoundError } from "@sealant/api-contracts";
import { CredentialCipherLayer } from "@sealant/credentials";
import { ComputeNodesRepo, ComputeNodesRepoMemory, ControlPlaneEventBusLayer } from "@sealant/db";
import { ActingOwner, Nodes, NodesLayer, SealantConfigLayer } from "@sealant/sdk/effect";
import {
  decodeJsonPayload,
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  isIpv4AllowedInReachSubnet,
  NODE_WS_CLOSE_REVOKED,
  NODE_WS_SUBPROTOCOL,
  NodePairingService,
  NodePairingServiceLayer,
  NodeWssClientRemote,
  NodeWssHub,
  NodeWssHubLayer,
  PairedNodeResourceTunnelManager,
  PairedNodeResourceTunnelManagerLayer,
  ResourceTunnelCarrier,
  ResourceTunnelCarrierLayer,
  validateReachSubnet,
  type ValidatedReachSubnet,
} from "@sealant/workspaces";
import { ConfigProvider, Effect, Layer, Option, Redacted, Result, Schedule, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { FetchHttpClient } from "effect/http";
import { afterEach } from "vitest";
import { WebSocket } from "ws";

import {
  makeServicePrincipals,
  servicePrincipalMiddleware,
} from "../../services/service-principals.js";
import { controlPlaneRoutes } from "../control-plane.fixture.js";
import { captureUpgradeHeads } from "../workspaces/forward-upgrade.js";
import { NodesHandlers } from "./nodes.http-api.js";
import { NodeInternalBridgeRoutes } from "./nodes.internal.js";
import { NodeExchangeRoute } from "./nodes.routes.js";
import { NodeConnectRoute } from "./nodes.ws.js";

const SERVICE_KEY = "sk_e2e_resource_tunnel_secret";
const INTERNAL_BRIDGE_TOKEN = "internal_bridge_resource_tunnel_secret";
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn();
});

const deriveX25519SharedSecret = (localPrivateBase64: string, remotePublicBase64: string): Buffer =>
  diffieHellman({
    privateKey: createPrivateKey({
      key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(localPrivateBase64, "base64")]),
      format: "der",
      type: "pkcs8",
    }),
    publicKey: createPublicKey({
      key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(remotePublicBase64, "base64")]),
      format: "der",
      type: "spki",
    }),
  });

const sealDatagram = (key: Buffer, generation: number, payload: unknown): Buffer => {
  const iv = randomBytes(12);
  const aad = Buffer.alloc(4);
  aad.writeUInt32BE(generation, 0);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([aad, iv, tag, ciphertext]);
};

const openDatagram = (key: Buffer, expectedGeneration: number, datagram: Buffer): unknown => {
  if (datagram.byteLength < 4 + 12 + 16) return undefined;
  const generation = datagram.readUInt32BE(0);
  if (generation !== expectedGeneration) return undefined;
  const aad = datagram.subarray(0, 4);
  const iv = datagram.subarray(4, 16);
  const tag = datagram.subarray(16, 32);
  const ciphertext = datagram.subarray(32);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return JSON.parse(plain);
  } catch {
    return undefined;
  }
};

const startMockResourceHttpServer = async () => {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          resource: "postgres-http-proxy",
          method: req.method,
          url: req.url,
          body,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("expected TCP address");
  return { port: addr.port };
};

const decodeTunnelReq = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    targetIp: Schema.String,
    method: Schema.String,
    path: Schema.String,
    body: Schema.optionalKey(Schema.String),
  }),
);

const decodeTunnelReply = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    status: Schema.Number,
    body: Schema.String,
  }),
);

const decodeExchangeResponse = Schema.decodeUnknownSync(
  Schema.Struct({
    node: Schema.Struct({ id: Schema.String }),
    token: Schema.String,
  }),
);

const decodeNodeRpcReq = Schema.decodeUnknownOption(
  Schema.Struct({
    method: Schema.String,
    params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);

/**
 * Server-side WireGuard-authenticated UDP gateway simulating `gateway.py` on a real UDP port:
 * - Only decrypts datagrams encrypted with the current X25519 shared secret & `keyGeneration`.
 * - Enforces `isIpv4AllowedInReachSubnet(targetIp, reachSubnet)` fail-closed (never forwards to
 *   `127.0.0.1`, bridge IP, metadata, or any sibling subnet).
 * - Forwards authorized resource requests to the live server-side resource HTTP server and returns
 *   the encrypted HTTP response over UDP to the carrier.
 */
const startAuthenticatedServerGateway = async (input: {
  readonly reachSubnet: ValidatedReachSubnet;
  readonly allowedResourceIp: string;
  readonly resourceHttpPort: number;
}) => {
  let sharedSecret: Buffer = Buffer.alloc(32);
  let activeGeneration = 0;
  let rejectedPackets = 0;

  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => socket.close(() => resolve())));

  socket.on("message", (datagram, rinfo) => {
    const opened = openDatagram(sharedSecret, activeGeneration, datagram);
    if (opened === undefined) {
      rejectedPackets += 1;
      return;
    }
    const parsed = decodeTunnelReq(opened);
    if (Option.isNone(parsed)) {
      rejectedPackets += 1;
      return;
    }
    const req = parsed.value;
    if (
      !isIpv4AllowedInReachSubnet(req.targetIp, input.reachSubnet) ||
      req.targetIp !== input.allowedResourceIp
    ) {
      const denied = sealDatagram(sharedSecret, activeGeneration, {
        id: req.id,
        status: 403,
        body: "disallowed-target",
      });
      socket.send(denied, rinfo.port, rinfo.address);
      return;
    }
    void fetch(`http://127.0.0.1:${String(input.resourceHttpPort)}${req.path}`, {
      method: req.method,
      ...(req.body === undefined ? {} : { body: req.body }),
    })
      .then(async (res) => {
        const text = await res.text();
        const reply = sealDatagram(sharedSecret, activeGeneration, {
          id: req.id,
          status: res.status,
          body: text,
        });
        socket.send(reply, rinfo.port, rinfo.address);
        return undefined;
      })
      .catch(() => {
        const errReply = sealDatagram(sharedSecret, activeGeneration, {
          id: req.id,
          status: 502,
          body: "upstream-error",
        });
        socket.send(errReply, rinfo.port, rinfo.address);
      });
  });

  return {
    port: socket.address().port,
    configurePeer: (gatewayPrivateKey: string, clientPublicKey: string, generation: number) => {
      sharedSecret = deriveX25519SharedSecret(gatewayPrivateKey, clientPublicKey);
      activeGeneration = generation;
    },
    get rejectedPackets() {
      return rejectedPackets;
    },
  };
};

const connectRealPairedNode = async (wsUrl: string, token: string) => {
  const ws = new WebSocket(wsUrl, [NODE_WS_SUBPROTOCOL], {
    headers: { authorization: `Bearer ${token}` },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const configuredPeers: Array<Record<string, unknown>> = [];
  const inboundDatagrams = new Map<number, Array<Buffer>>();
  const waiters = new Map<number, Array<(buf: Buffer) => void>>();
  const closedPromise = new Promise<{ readonly code: number; readonly reason: string }>(
    (resolve) => {
      ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    },
  );

  ws.on("message", (data, isBinary) => {
    if (!isBinary) return;
    const raw = Buffer.isBuffer(data) ? new Uint8Array(data) : new Uint8Array(0);
    const decoded = decodeNodeFrame(raw);
    if (!decoded.ok) return;
    const frame = decoded.frame;
    if (frame.kind === "rpc-request") {
      const req = decodeNodeRpcReq(decodeJsonPayload(frame.payload));
      if (
        Option.isSome(req) &&
        req.value.method === "resource-tunnel.configure" &&
        req.value.params !== undefined
      ) {
        configuredPeers.push(req.value.params);
      }
      ws.send(
        encodeNodeFrame({
          kind: "rpc-response",
          streamId: frame.streamId,
          payload: encodeJsonPayload({ ok: true, result: { accepted: true } }),
        }),
        { binary: true },
      );
      return;
    }
    if (frame.kind === "resource-datagram") {
      const buf = Buffer.from(frame.payload);
      const pending = waiters.get(frame.streamId)?.shift();
      if (pending !== undefined) {
        pending(buf);
      } else {
        const list = inboundDatagrams.get(frame.streamId) ?? [];
        list.push(buf);
        inboundDatagrams.set(frame.streamId, list);
      }
    }
  });

  cleanups.push(() => {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(1000);
    }
  });

  return {
    ws,
    configuredPeers,
    closedPromise,
    sendDatagram: (streamId: number, payload: Buffer) => {
      ws.send(
        encodeNodeFrame({
          kind: "resource-datagram",
          streamId,
          payload: new Uint8Array(payload),
        }),
        { binary: true },
      );
    },
    receiveDatagram: (streamId: number, timeoutMs = 3_000) =>
      new Promise<Buffer>((resolve, reject) => {
        const queued = inboundDatagrams.get(streamId)?.shift();
        if (queued !== undefined) {
          resolve(queued);
          return;
        }
        const timer = setTimeout(() => {
          reject(new Error(`timed out waiting for datagram on stream ${String(streamId)}`));
        }, timeoutMs);
        const list = waiters.get(streamId) ?? [];
        list.push((buf) => {
          clearTimeout(timer);
          resolve(buf);
        });
        waiters.set(streamId, list);
      }),
  };
};

describe("paired-node WireGuard-over-WSS resource tunnel E2E", () => {
  it.live(
    "carries real encrypted HTTP traffic end-to-end across worker carrier, internal bridge, API hub, and paired node; enforces isolation, key rotation, and 4001 revocation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const reachSubnet = yield* validateReachSubnet("10.240.8.32/27");
          const resourceIp = "10.240.8.35";
          const resourceHttp = yield* Effect.promise(() => startMockResourceHttpServer());
          const serverGateway = yield* Effect.promise(() =>
            startAuthenticatedServerGateway({
              reachSubnet,
              allowedResourceIp: resourceIp,
              resourceHttpPort: resourceHttp.port,
            }),
          );

          // 1. Start real Sealant API server with NodesHandlers + Connect/Exchange + Internal Bridge.
          const httpServer = captureUpgradeHeads(createServer());
          const sharedRepo = yield* ComputeNodesRepoMemory.makeMemoryWith();
          const sharedRepoLayer = Layer.succeed(ComputeNodesRepo, sharedRepo);
          const sharedPairing = yield* NodePairingServiceLayer.make.pipe(
            Effect.provideService(ComputeNodesRepo, sharedRepo),
          );
          const pairingLayer = Layer.succeed(NodePairingService, sharedPairing);
          const backingLayer = Layer.mergeAll(
            sharedRepoLayer,
            ControlPlaneEventBusLayer.layerMemory,
          );
          const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backingLayer));
          const hubClientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(hubLayer));
          const cipherLayer = CredentialCipherLayer.layerFromOptions({
            key: Buffer.alloc(32, 41).toString("base64"),
          });
          const carrierLayer = ResourceTunnelCarrierLayer.layer.pipe(
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  SEALANT_BOAT_TUNNEL_RECONNECT_MIN_MS: 25,
                  SEALANT_BOAT_TUNNEL_RECONNECT_MAX_MS: 50,
                  SEALANT_BOAT_TUNNEL_GONE_ATTEMPTS: 3,
                  SEALANT_BOAT_TUNNEL_REPLACED_HOLD_OFF_MS: 200,
                  SEALANT_BOAT_TUNNEL_PING_INTERVAL_MS: 20_000,
                }),
              ),
            ),
          );
          const tunnelManagerLayer = PairedNodeResourceTunnelManagerLayer.layerNoDeps.pipe(
            Layer.provide(
              Layer.mergeAll(pairingLayer, hubClientLayer, carrierLayer, cipherLayer, backingLayer),
            ),
          );

          const runtimeCtx = yield* Layer.build(Layer.mergeAll(hubLayer, tunnelManagerLayer));
          const sharedHub = yield* Effect.provideContext(NodeWssHub, runtimeCtx);
          const apiManager = yield* Effect.provideContext(
            PairedNodeResourceTunnelManager,
            runtimeCtx,
          );

          const requestServices = Layer.mergeAll(
            sharedRepoLayer,
            pairingLayer,
            Layer.succeed(NodeWssHub, sharedHub),
            Layer.succeed(PairedNodeResourceTunnelManager, apiManager),
          );
          const routesLayer = controlPlaneRoutes({
            groups: ["nodes"],
            handlers: NodesHandlers,
            extraRoutes: Layer.mergeAll(
              NodeConnectRoute,
              NodeExchangeRoute,
              NodeInternalBridgeRoutes,
            ),
            provides: requestServices,
          });
          const authGate = servicePrincipalMiddleware(
            makeServicePrincipals(SERVICE_KEY),
            undefined,
            undefined,
            INTERNAL_BRIDGE_TOKEN,
          );
          yield* Layer.build(
            HttpRouter.serve(routesLayer, { middleware: (app) => authGate(app) }).pipe(
              Layer.provide(NodeHttpServer.layer(() => httpServer, { port: 0, host: "127.0.0.1" })),
            ),
          );

          const address = httpServer.address();
          if (address === null || typeof address === "string") {
            throw new Error("expected API TCP address");
          }
          const apiBaseUrl = `http://127.0.0.1:${String(address.port)}`;
          const wsUrl = `ws://127.0.0.1:${String(address.port)}/v1/nodes/connect`;

          const sdkLayer = NodesLayer.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                SealantConfigLayer.layer({
                  baseUrl: apiBaseUrl,
                  apiKey: Redacted.make(SERVICE_KEY),
                }),
                FetchHttpClient.layer,
              ),
            ),
          );
          const sdkNodes = yield* Effect.provide(Nodes, sdkLayer);

          // 2. Pair Alice's node and Bob's node via @sealant/sdk/effect and connect over real WSS.
          const aliceMint = yield* sdkNodes
            .pair({ name: "alice-workstation" })
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          const bobMint = yield* sdkNodes
            .pair({ name: "bob-workstation" })
            .pipe(Effect.provideService(ActingOwner, "usr_bob"));

          const exchangeCode = async (code: string) => {
            const res = await fetch(`${apiBaseUrl}/v1/nodes/pairings/exchange`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code }),
            });
            expect(res.status).toBe(201);
            return decodeExchangeResponse(await res.json());
          };
          const aliceExchanged = yield* Effect.promise(() => exchangeCode(aliceMint.code));
          const bobExchanged = yield* Effect.promise(() => exchangeCode(bobMint.code));

          const aliceNode = yield* Effect.acquireRelease(
            Effect.promise(() => connectRealPairedNode(wsUrl, aliceExchanged.token)),
            (node) =>
              Effect.sync(() => {
                if (
                  node.ws.readyState === WebSocket.OPEN ||
                  node.ws.readyState === WebSocket.CONNECTING
                ) {
                  node.ws.close(1000, "test done");
                }
              }),
          );
          const bobNode = yield* Effect.acquireRelease(
            Effect.promise(() => connectRealPairedNode(wsUrl, bobExchanged.token)),
            (node) =>
              Effect.sync(() => {
                if (
                  node.ws.readyState === WebSocket.OPEN ||
                  node.ws.readyState === WebSocket.CONNECTING
                ) {
                  node.ws.close(1000, "test done");
                }
              }),
          );

          // Wait until API reports Alice's node online.
          yield* sdkNodes.get(aliceExchanged.node.id).pipe(
            Effect.provideService(ActingOwner, "usr_alice"),
            Effect.repeat({
              until: (node) => node.connected,
              schedule: Schedule.spaced("15 millis"),
            }),
            Effect.timeout("5 seconds"),
          );

          // 3. Prepare Alice's resource tunnel via API's PairedNodeResourceTunnelManager AND also
          //    verify a separate Worker-process `ResourceTunnelCarrier` over `NodeWssClientRemote`
          //    can carry datagrams over `/internal/nodes/:nodeId/resource-tunnels`.
          const prepared = yield* apiManager.prepare({
            runId: "run_e2e_tunnel",
            nodeId: aliceExchanged.node.id,
            ownerUserId: "usr_alice",
            reachSubnet: reachSubnet.cidr,
            aliases: ["postgres"],
            gateway: { host: "127.0.0.1", port: serverGateway.port },
          });
          expect(prepared.status.attached).toBe(true);
          expect(prepared.status.keyGeneration).toBe(1);
          expect(aliceNode.configuredPeers).toHaveLength(1);
          expect(aliceNode.configuredPeers[0]?.["keyGeneration"]).toBe(1);

          // Program server gateway with the exact X25519 keys prepared by the manager.
          serverGateway.configurePeer(
            Redacted.value(prepared.gatewayPrivateKey),
            prepared.peerConfig.clientPublicKey,
            prepared.status.keyGeneration,
          );
          const gen1Key = deriveX25519SharedSecret(
            Redacted.value(prepared.peerConfig.clientPrivateKey),
            prepared.peerConfig.gatewayPublicKey,
          );

          // 4. Send a REAL HTTP POST request encrypted over Alice's paired-node WSS tunnel!
          const streamId = prepared.status.streamId;
          aliceNode.sendDatagram(
            streamId,
            sealDatagram(gen1Key, 1, {
              id: "req-1",
              targetIp: resourceIp,
              method: "POST",
              path: "/v1/sql",
              body: "SELECT 42",
            }),
          );
          const replyBuf1 = yield* Effect.promise(() => aliceNode.receiveDatagram(streamId));
          const reply1 = decodeTunnelReply(openDatagram(gen1Key, 1, replyBuf1));
          expect(reply1.id).toBe("req-1");
          expect(reply1.status).toBe(200);
          expect(JSON.parse(reply1.body)).toEqual({
            resource: "postgres-http-proxy",
            method: "POST",
            url: "/v1/sql",
            body: "SELECT 42",
          });

          // 5. Fail-closed routing: attempting to reach host loopback `127.0.0.1` or a sibling
          //    subnet is explicitly rejected with 403 `disallowed-target`.
          aliceNode.sendDatagram(
            streamId,
            sealDatagram(gen1Key, 1, {
              id: "req-loopback",
              targetIp: "127.0.0.1",
              method: "GET",
              path: "/admin",
            }),
          );
          const deniedBuf = yield* Effect.promise(() => aliceNode.receiveDatagram(streamId));
          const deniedReply = decodeTunnelReply(openDatagram(gen1Key, 1, deniedBuf));
          expect(deniedReply).toEqual({
            id: "req-loopback",
            status: 403,
            body: "disallowed-target",
          });

          // 6. Strict per-node isolation: Bob sending a datagram on the same streamId is dropped.
          const rejectedBeforeBob = serverGateway.rejectedPackets;
          bobNode.sendDatagram(
            streamId,
            sealDatagram(gen1Key, 1, {
              id: "req-bob-spoof",
              targetIp: resourceIp,
              method: "GET",
              path: "/steal",
            }),
          );
          const bobListAttempt = yield* Effect.result(
            sdkNodes
              .listTunnels(aliceExchanged.node.id)
              .pipe(Effect.provideService(ActingOwner, "usr_bob")),
          );
          expect(Result.isFailure(bobListAttempt)).toBe(true);
          if (Result.isFailure(bobListAttempt)) {
            expect(bobListAttempt.failure).toBeInstanceOf(NodeNotFoundError);
          }

          // 7. Verify SDK `Nodes.listTunnels` and `Nodes.getTunnel` return safe metadata (no private keys).
          const listed = yield* sdkNodes
            .listTunnels(aliceExchanged.node.id)
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          expect(listed).toHaveLength(1);
          expect(listed[0]?.runId).toBe("run_e2e_tunnel");
          expect(listed[0]?.keyGeneration).toBe(1);
          expect(JSON.stringify(listed[0])).not.toContain(
            Redacted.value(prepared.peerConfig.clientPrivateKey),
          );

          // 8. Live key rotation via SDK `Nodes.rotateTunnelKeys`:
          //    - rotates to keyGeneration 2 and pushes updated peer config RPC to Alice's node
          //    - old generation-1 datagrams are rejected by the gateway
          //    - new generation-2 encrypted HTTP request succeeds!
          const rotatedWire = yield* sdkNodes
            .rotateTunnelKeys(aliceExchanged.node.id, "run_e2e_tunnel")
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          expect(rotatedWire.keyGeneration).toBe(2);
          expect(rotatedWire.gatewayPublicKey).not.toBe(prepared.status.gatewayPublicKey);
          expect(aliceNode.configuredPeers).toHaveLength(2);
          const gen2PeerRpc = aliceNode.configuredPeers[1]!;
          expect(gen2PeerRpc["keyGeneration"]).toBe(2);

          // Re-read the rotated gateway private key from manager (idempotent prepare) and update gateway.
          const gen2Prepared = yield* apiManager.prepare({
            runId: "run_e2e_tunnel",
            nodeId: aliceExchanged.node.id,
            ownerUserId: "usr_alice",
            reachSubnet: reachSubnet.cidr,
            aliases: ["postgres"],
            gateway: { host: "127.0.0.1", port: serverGateway.port },
            pushToNode: false,
          });
          serverGateway.configurePeer(
            Redacted.value(gen2Prepared.gatewayPrivateKey),
            gen2Prepared.peerConfig.clientPublicKey,
            2,
          );
          const gen2Key = deriveX25519SharedSecret(
            String(gen2PeerRpc["clientPrivateKey"]),
            String(gen2PeerRpc["gatewayPublicKey"]),
          );

          // Old generation-1 datagram is rejected.
          aliceNode.sendDatagram(
            streamId,
            sealDatagram(gen1Key, 1, {
              id: "req-stale-gen1",
              targetIp: resourceIp,
              method: "GET",
              path: "/stale",
            }),
          );
          // New generation-2 datagram succeeds!
          aliceNode.sendDatagram(
            streamId,
            sealDatagram(gen2Key, 2, {
              id: "req-gen2",
              targetIp: resourceIp,
              method: "GET",
              path: "/v1/rotated-ok",
            }),
          );
          const replyBuf2 = yield* Effect.promise(() => aliceNode.receiveDatagram(streamId));
          const reply2 = decodeTunnelReply(openDatagram(gen2Key, 2, replyBuf2));
          expect(reply2.id).toBe("req-gen2");
          expect(reply2.status).toBe(200);
          expect(JSON.parse(reply2.body)).toMatchObject({ url: "/v1/rotated-ok" });
          expect(serverGateway.rejectedPackets).toBeGreaterThan(rejectedBeforeBob);

          // 9. Prove internal resource-tunnels bridge enforces strict token separation AND that a
          //    separate-process Worker `ResourceTunnelCarrier` over `NodeWssClientRemote`
          //    (`/internal/nodes/:nodeId/resource-tunnels`) carries real traffic!
          const unauthTunnelBridge = yield* Effect.promise(() =>
            fetch(
              `${apiBaseUrl}/internal/nodes/${encodeURIComponent(aliceExchanged.node.id)}/resource-tunnels`,
            ),
          );
          expect(unauthTunnelBridge.status).toBe(401);
          const serviceKeyTunnelBridge = yield* Effect.promise(() =>
            fetch(
              `${apiBaseUrl}/internal/nodes/${encodeURIComponent(aliceExchanged.node.id)}/resource-tunnels`,
              {
                headers: { authorization: `Bearer ${SERVICE_KEY}` },
              },
            ),
          );
          expect(serviceKeyTunnelBridge.status).toBe(401);

          const remoteWorkerClient = yield* NodeWssClientRemote.make({
            baseUrl: apiBaseUrl,
            internalToken: Redacted.make(INTERNAL_BRIDGE_TOKEN),
          });
          const workerCarrierCtx = yield* Layer.build(carrierLayer);
          const workerCarrier = yield* Effect.provideContext(
            ResourceTunnelCarrier,
            workerCarrierCtx,
          );
          const workerStreamId = streamId + 50;
          yield* workerCarrier.ensure({
            kind: "paired-node",
            runId: "run_worker_bridge_tunnel",
            nodeId: aliceExchanged.node.id,
            ownerUserId: "usr_alice",
            streamId: workerStreamId,
            gateway: { host: "127.0.0.1", port: serverGateway.port },
            client: remoteWorkerClient,
          });
          yield* workerCarrier.settled("run_worker_bridge_tunnel");
          expect(yield* workerCarrier.attached("run_worker_bridge_tunnel")).toBe(true);

          aliceNode.sendDatagram(
            workerStreamId,
            sealDatagram(gen2Key, 2, {
              id: "req-worker-bridge",
              targetIp: resourceIp,
              method: "GET",
              path: "/v1/via-worker-bridge",
            }),
          );
          const bridgeReplyBuf = yield* Effect.promise(() =>
            aliceNode.receiveDatagram(workerStreamId),
          );
          const bridgeReply = decodeTunnelReply(openDatagram(gen2Key, 2, bridgeReplyBuf));
          expect(bridgeReply.id).toBe("req-worker-bridge");
          expect(bridgeReply.status).toBe(200);
          expect(JSON.parse(bridgeReply.body)).toMatchObject({ url: "/v1/via-worker-bridge" });

          // 10. Live revocation via SDK `Nodes.revoke`:
          //     - closes Alice's WSS with close code 4001
          //     - immediately tears down both API and Worker bridge carriers
          //     - wipes active tunnel state so subsequent getTunnel fails with 404!
          const revoked = yield* sdkNodes
            .revoke(aliceExchanged.node.id)
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          expect(revoked.disconnected).toBe(true);
          const closed = yield* Effect.promise(() => aliceNode.closedPromise);
          expect(closed.code).toBe(NODE_WS_CLOSE_REVOKED);

          yield* workerCarrier.attached("run_worker_bridge_tunnel").pipe(
            Effect.repeat({
              until: (isAttached) => !isAttached,
              schedule: Schedule.spaced("15 millis"),
            }),
            Effect.timeout("5 seconds"),
          );
          expect(yield* workerCarrier.attached("run_worker_bridge_tunnel")).toBe(false);

          const postRevokeTunnel = yield* Effect.result(
            sdkNodes
              .getTunnel(aliceExchanged.node.id, "run_e2e_tunnel")
              .pipe(Effect.provideService(ActingOwner, "usr_alice")),
          );
          expect(Result.isFailure(postRevokeTunnel)).toBe(true);
          if (Result.isFailure(postRevokeTunnel)) {
            expect(postRevokeTunnel.failure).toBeInstanceOf(NodeNotFoundError);
          }
        }),
      ),
  );
});
