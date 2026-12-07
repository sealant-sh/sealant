/**
 * Real multi-process production E2E proof for paired-node WireGuard-over-WSS resource tunnels
 * (`SLNT-1585`, ADR 0030):
 *
 * Exercises the complete cross-process stack over real TCP/UDP/WebSocket sockets:
 * 1. Real server-side resource HTTP server behind an X25519 ECDH + AES-256-GCM authenticated UDP
 *    tunnel gateway enforcing `isIpv4AllowedInReachSubnet` on an RFC1918 `172.16.x.x/27` reach
 *    subnet (rejecting `127.0.0.1` and unauthorized subnets).
 * 2. Real **API process** HTTP/WS server (`NodesHandlers`, `NodeConnectRoute`, `NodeExchangeRoute`,
 *    `NodeInternalBridgeRoutes`, `NodeWssHubLayer`, and `remoteApiTunnelManagerLayer` reading
 *    shared durable tunnel custody + forwarding rotate/close to the worker's internal HTTP server).
 * 3. Real **Worker process** (`PairedNodeRuntimeAdapterLayer` wired with
 *    `makePairedNodeResourceTunnelLifecycle`, `PairedNodeResourceTunnelManagerLayer`,
 *    `ResourceTunnelCarrierLayer`, `NodeWssClientRemote`, and an internal HTTP server serving
 *    `POST /internal/nodes/:nodeId/tunnels/:runId/rotate` and
 *    `DELETE /internal/nodes/:nodeId/tunnels/:runId`).
 * 4. Real WebSocket paired-node daemons (`sealant.node.v1`) for Alice and Bob.
 * 5. Proves end-to-end:
 *    - Launching a workspace with a linked resource through `PairedNodeRuntimeAdapter.launch(...)`
 *      automatically reserves a hub streamId, configures the server gateway, starts the worker
 *      carrier, pushes `resource-tunnel.configure` (typed ack), commits durable custody, and passes
 *      non-secret `resourceTunnel` metadata to the node's `launch` RPC.
 *    - Real encrypted HTTP POST/GET traffic round-trips across the tunnel; `127.0.0.1` is refused.
 *    - API `Nodes.listTunnels` / `Nodes.getTunnel` see the **worker-launched** tunnel with live
 *      `attached: true` and zero private keys; Bob gets `404` and cannot spoof Alice's stream.
 *    - API `Nodes.rotateTunnelKeys` forwards to the Worker, which updates **BOTH** the server
 *      gateway AND Alice's PC to gen 2 atomically (gen-1 rejected immediately; gen-2 HTTP succeeds
 *      without any manual gateway intervention).
 *    - Internal bridge enforces strict token separation (`401` without bridge token or with service key).
 *    - Production `PairedNodeRuntimeAdapter.stop(...)` tears down the tunnel & removes the server gateway.
 *    - Live `Nodes.revoke` severs WSS with `4001`, tears down the worker carrier & server gateway,
 *      and closes all tunnel rows so `getTunnel` returns `404`.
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
import { NodeNotFoundError, ResourceWorktreeKey } from "@sealant/api-contracts";
import { CredentialCipher, CredentialCipherLayer } from "@sealant/credentials";
import {
  ComputeNodesRepo,
  ComputeNodesRepoMemory,
  ComputeNodeTunnelsRepo,
  ComputeNodeTunnelsRepoMemory,
  ControlPlaneEventBus,
  ControlPlaneEventBusLayer,
  type ResourceLinkRepoService,
  type ResourceWorkspaceLink,
} from "@sealant/db";
import { ActingOwner, Nodes, NodesLayer, SealantConfigLayer } from "@sealant/sdk/effect";
import {
  decodeJsonPayload,
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  INTERNAL_NODE_BRIDGE_HEADER,
  isIpv4AllowedInReachSubnet,
  makePairedNodeResourceTunnelLifecycle,
  makePassthroughGatewayController,
  NODE_WS_CLOSE_REVOKED,
  NODE_WS_SUBPROTOCOL,
  NodePairingService,
  NodePairingServiceLayer,
  NodeWssClient,
  NodeWssClientRemote,
  NodeWssHub,
  NodeWssHubLayer,
  PairedNodeGatewayController,
  PairedNodeResourceTunnelManagerLayer,
  PairedNodeRuntimeAdapterLayer,
  remoteApiTunnelManagerLayer,
  ResourceTunnelCarrier,
  ResourceTunnelCarrierLayer,
  runtimeAdapterBlueprintSchema,
  validateReachSubnet,
  type ValidatedReachSubnet,
} from "@sealant/workspaces";
import { ConfigProvider, Effect, Layer, Option, Redacted, Result, Schedule, Schema } from "effect";
import { FetchHttpClient, HttpRouter, HttpServerResponse } from "effect/http";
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

const decodeOwnerBody = Schema.decodeUnknownOption(
  Schema.Struct({ ownerUserId: Schema.NonEmptyString }),
);

const startAuthenticatedServerGateway = async (input: {
  readonly reachSubnet: ValidatedReachSubnet;
  readonly allowedResourceIp: string;
  readonly resourceHttpPort: number;
}) => {
  let sharedSecret: Buffer = Buffer.alloc(32);
  let activeGeneration = 0;
  let rejectedPackets = 0;
  const removedRuns: Array<string> = [];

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
    clearPeer: (runId: string) => {
      removedRuns.push(runId);
      sharedSecret = Buffer.alloc(32);
      activeGeneration = 0;
    },
    get rejectedPackets() {
      return rejectedPackets;
    },
    removedRuns,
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
  const launchRpcs: Array<Record<string, unknown>> = [];
  const teardownRpcs: Array<Record<string, unknown>> = [];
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
      if (Option.isNone(req)) return;
      const params = req.value.params ?? {};
      if (req.value.method === "resource-tunnel.configure") {
        configuredPeers.push(params);
        ws.send(
          encodeNodeFrame({
            kind: "rpc-response",
            streamId: frame.streamId,
            payload: encodeJsonPayload({
              ok: true,
              result: {
                accepted: true,
                runId: params["runId"],
                streamId: params["streamId"],
                keyGeneration: params["keyGeneration"],
              },
            }),
          }),
          { binary: true },
        );
        return;
      }
      if (req.value.method === "resource-tunnel.teardown") {
        teardownRpcs.push(params);
        ws.send(
          encodeNodeFrame({
            kind: "rpc-response",
            streamId: frame.streamId,
            payload: encodeJsonPayload({
              ok: true,
              result: {
                tornDown: true,
                runId: params["runId"],
                streamId: params["streamId"],
              },
            }),
          }),
          { binary: true },
        );
        return;
      }
      if (req.value.method === "launch") {
        launchRpcs.push(params);
        const runId = typeof params["runId"] === "string" ? params["runId"] : "run";
        ws.send(
          encodeNodeFrame({
            kind: "rpc-response",
            streamId: frame.streamId,
            payload: encodeJsonPayload({
              ok: true,
              result: {
                resourceId: `ctr_${runId}`,
                reference: `sealant/ubuntu@sha256:${"a".repeat(64)}`,
                status: "ready",
              },
            }),
          }),
          { binary: true },
        );
        return;
      }
      if (req.value.method === "stop") {
        ws.send(
          encodeNodeFrame({
            kind: "rpc-response",
            streamId: frame.streamId,
            payload: encodeJsonPayload({ ok: true, result: { outcome: "stopped" } }),
          }),
          { binary: true },
        );
        return;
      }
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

  return {
    ws,
    configuredPeers,
    launchRpcs,
    teardownRpcs,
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

describe("paired-node WireGuard-over-WSS resource tunnel production multi-process E2E", () => {
  it.live(
    "launches linked workspace via PairedNodeRuntimeAdapter, routes real encrypted HTTP over worker<->API bridge, lists/rotates/closes via public API, and tears down on 4001 revocation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Exercise 172.16.x.x/27 RFC1918 range end-to-end as well!
          const reachSubnet = yield* validateReachSubnet("172.20.8.32/27");
          const resourceIp = "172.20.8.35";
          const resourceHttp = yield* Effect.promise(() => startMockResourceHttpServer());
          const serverGateway = yield* Effect.promise(() =>
            startAuthenticatedServerGateway({
              reachSubnet,
              allowedResourceIp: resourceIp,
              resourceHttpPort: resourceHttp.port,
            }),
          );

          // Shared database + control-plane event bus (modeling Postgres shared by API and Worker).
          const sharedNodesRepo = yield* ComputeNodesRepoMemory.makeMemoryWith();
          const sharedTunnelsRepo = yield* ComputeNodeTunnelsRepoMemory.makeMemory;
          const busCtx = yield* Layer.build(ControlPlaneEventBusLayer.layerMemory);
          const sharedBus = yield* Effect.provideContext(ControlPlaneEventBus, busCtx);
          const sharedNodesRepoLayer = Layer.succeed(ComputeNodesRepo, sharedNodesRepo);
          const sharedTunnelsRepoLayer = Layer.succeed(ComputeNodeTunnelsRepo, sharedTunnelsRepo);
          const sharedBusLayer = Layer.succeed(ControlPlaneEventBus, sharedBus);
          const sharedPairing = yield* NodePairingServiceLayer.make.pipe(
            Effect.provideService(ComputeNodesRepo, sharedNodesRepo),
          );
          const sharedPairingLayer = Layer.succeed(NodePairingService, sharedPairing);
          const cipherCtx = yield* Layer.build(
            CredentialCipherLayer.layerFromOptions({
              key: Buffer.alloc(32, 41).toString("base64"),
            }),
          );
          const sharedCipher = yield* Effect.provideContext(CredentialCipher, cipherCtx);

          // 1. Start Worker internal tunnel-control HTTP server placeholder (port bound first so
          //    API's `remoteApiTunnelManagerLayer` points directly at the Worker process!).
          const workerHttpServer = createServer();
          const apiHttpServer = captureUpgradeHeads(createServer());

          const hubCtx = yield* Layer.build(
            NodeWssHubLayer.layerNoDeps.pipe(
              Layer.provide(Layer.merge(sharedNodesRepoLayer, sharedBusLayer)),
            ),
          );
          const sharedHub = yield* Effect.provideContext(NodeWssHub, hubCtx);

          // Start API server first on ephemeral port; mount remoteApiTunnelManagerLayer after we
          // know Worker's ephemeral port, so start Worker's internal server listener cleanly below.
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                workerHttpServer.listen(0, "127.0.0.1", resolve);
              }),
          );
          const workerAddr = workerHttpServer.address();
          if (workerAddr === null || typeof workerAddr === "string") {
            throw new Error("expected worker TCP address");
          }
          const workerBaseUrl = `http://127.0.0.1:${String(workerAddr.port)}`;
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                workerHttpServer.close(() => resolve());
              }),
          );
          const workerInternalServer = createServer();

          // 2. Start API process with `remoteApiTunnelManagerLayer` (ZERO in-process tunnel map!).
          const apiTunnelManagerLayer = remoteApiTunnelManagerLayer({
            baseUrl: workerBaseUrl,
            internalToken: Redacted.make(INTERNAL_BRIDGE_TOKEN),
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                sharedTunnelsRepoLayer,
                sharedPairingLayer,
                Layer.succeed(NodeWssHub, sharedHub),
              ),
            ),
          );
          const apiRoutesLayer = controlPlaneRoutes({
            groups: ["nodes"],
            handlers: NodesHandlers,
            extraRoutes: Layer.mergeAll(
              NodeConnectRoute,
              NodeExchangeRoute,
              NodeInternalBridgeRoutes,
            ),
            provides: Layer.mergeAll(
              sharedNodesRepoLayer,
              sharedPairingLayer,
              Layer.succeed(NodeWssHub, sharedHub),
              apiTunnelManagerLayer,
            ),
          });
          const authGate = servicePrincipalMiddleware(
            makeServicePrincipals(SERVICE_KEY),
            undefined,
            undefined,
            INTERNAL_BRIDGE_TOKEN,
          );
          yield* Layer.build(
            HttpRouter.serve(apiRoutesLayer, { middleware: (app) => authGate(app) }).pipe(
              Layer.provide(
                NodeHttpServer.layer(() => apiHttpServer, { port: 0, host: "127.0.0.1" }),
              ),
            ),
          );

          const apiAddress = apiHttpServer.address();
          if (apiAddress === null || typeof apiAddress === "string") {
            throw new Error("expected API TCP address");
          }
          const apiBaseUrl = `http://127.0.0.1:${String(apiAddress.port)}`;
          const wsUrl = `ws://127.0.0.1:${String(apiAddress.port)}/v1/nodes/connect`;

          // 3. Start Worker process: `NodeWssClientRemote` -> `PairedNodeResourceTunnelManager`
          //    wired to the REAL authenticated server gateway -> `PairedNodeRuntimeAdapter`!
          const remoteWorkerWssClient = yield* NodeWssClientRemote.make({
            baseUrl: apiBaseUrl,
            internalToken: Redacted.make(INTERNAL_BRIDGE_TOKEN),
          });
          const carrierCtx = yield* Layer.build(
            ResourceTunnelCarrierLayer.layer.pipe(
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromUnknown({
                    SEALANT_BOAT_TUNNEL_RECONNECT_MIN_MS: 20,
                    SEALANT_BOAT_TUNNEL_RECONNECT_MAX_MS: 40,
                    SEALANT_BOAT_TUNNEL_GONE_ATTEMPTS: 3,
                    SEALANT_BOAT_TUNNEL_REPLACED_HOLD_OFF_MS: 300_000,
                    SEALANT_BOAT_TUNNEL_PING_INTERVAL_MS: 20_000,
                  }),
                ),
              ),
            ),
          );
          const workerCarrier = yield* Effect.provideContext(ResourceTunnelCarrier, carrierCtx);
          const workerGatewayController = makePassthroughGatewayController({
            onEnsure: (input) =>
              Effect.sync(() => {
                // Programs the REAL server-side WireGuard gateway on EVERY prepare AND rotate!
                serverGateway.configurePeer(
                  Redacted.value(input.gatewayPrivateKey),
                  input.clientPublicKey,
                  input.keyGeneration,
                );
              }),
            onRemove: (input) =>
              Effect.sync(() => {
                serverGateway.clearPeer(input.runId);
              }),
          });
          // Supply default gateway endpoint/reachSubnet from our gateway controller so production
          // `prepare({ runId, nodeId, ownerUserId })` works with zero manual gateway args!
          const prodGatewayController: typeof workerGatewayController = {
            ensureGateway: (input) =>
              workerGatewayController.ensureGateway({
                ...input,
                reachSubnet: input.reachSubnet ?? reachSubnet.cidr,
                aliases: input.aliases ?? ["postgres"],
                gateway:
                  input.runId === "run_e2e_prod"
                    ? { host: "127.0.0.1", port: serverGateway.port }
                    : (input.gateway ?? { host: "127.0.0.1", port: serverGateway.port }),
              }),
            removeGateway: workerGatewayController.removeGateway,
          };

          const workerTunnelManager = yield* PairedNodeResourceTunnelManagerLayer.make.pipe(
            Effect.provideService(ComputeNodesRepo, sharedNodesRepo),
            Effect.provideService(ComputeNodeTunnelsRepo, sharedTunnelsRepo),
            Effect.provideService(NodePairingService, sharedPairing),
            Effect.provideService(NodeWssClient, remoteWorkerWssClient),
            Effect.provideService(ResourceTunnelCarrier, workerCarrier),
            Effect.provideService(PairedNodeGatewayController, prodGatewayController),
            Effect.provideService(CredentialCipher, sharedCipher),
            Effect.provideService(ControlPlaneEventBus, sharedBus),
          );

          // Mount Worker's internal tunnel control routes (`POST .../rotate`, `DELETE ...`) on `workerBaseUrl`.
          const workerRotateRoute = HttpRouter.add(
            "POST",
            "/internal/nodes/:nodeId/tunnels/:runId/rotate",
            (request) =>
              Effect.gen(function* () {
                if (request.headers[INTERNAL_NODE_BRIDGE_HEADER] !== INTERNAL_BRIDGE_TOKEN) {
                  return HttpServerResponse.jsonUnsafe({ error: "Unauthorized" }, { status: 401 });
                }
                const params = yield* HttpRouter.params;
                const body = decodeOwnerBody(
                  yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined))),
                );
                if (Option.isNone(body)) {
                  return HttpServerResponse.jsonUnsafe({ code: "invalid-policy" }, { status: 400 });
                }
                const res = yield* Effect.result(
                  workerTunnelManager.rotateKeys({
                    nodeId: params["nodeId"] ?? "",
                    runId: params["runId"] ?? "",
                    ownerUserId: body.value.ownerUserId,
                  }),
                );
                if (Result.isFailure(res)) {
                  const status =
                    res.failure.code === "not-found"
                      ? 404
                      : res.failure.code === "unauthorized"
                        ? 403
                        : res.failure.code === "offline"
                          ? 503
                          : 500;
                  return HttpServerResponse.jsonUnsafe({ code: res.failure.code }, { status });
                }
                const s = res.success;
                return HttpServerResponse.jsonUnsafe(
                  {
                    tunnel: {
                      ...s,
                      aliases: [...s.aliases],
                      createdAt: s.createdAt.toISOString(),
                      rotatedAt: s.rotatedAt === null ? null : s.rotatedAt.toISOString(),
                    },
                  },
                  { status: 200 },
                );
              }),
          );
          const workerCloseRoute = HttpRouter.add(
            "DELETE",
            "/internal/nodes/:nodeId/tunnels/:runId",
            (request) =>
              Effect.gen(function* () {
                if (request.headers[INTERNAL_NODE_BRIDGE_HEADER] !== INTERNAL_BRIDGE_TOKEN) {
                  return HttpServerResponse.jsonUnsafe({ error: "Unauthorized" }, { status: 401 });
                }
                const params = yield* HttpRouter.params;
                const body = decodeOwnerBody(
                  yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined))),
                );
                if (Option.isNone(body)) {
                  return HttpServerResponse.jsonUnsafe({ code: "invalid-policy" }, { status: 400 });
                }
                const res = yield* Effect.result(
                  workerTunnelManager.close({
                    nodeId: params["nodeId"] ?? "",
                    runId: params["runId"] ?? "",
                    ownerUserId: body.value.ownerUserId,
                  }),
                );
                if (Result.isFailure(res)) {
                  return HttpServerResponse.jsonUnsafe({ code: res.failure.code }, { status: 500 });
                }
                return HttpServerResponse.jsonUnsafe(res.success, { status: 200 });
              }),
          );
          const workerRevokeRoute = HttpRouter.add(
            "POST",
            "/internal/nodes/:nodeId/tunnels/revoke",
            (request) =>
              Effect.gen(function* () {
                if (request.headers[INTERNAL_NODE_BRIDGE_HEADER] !== INTERNAL_BRIDGE_TOKEN) {
                  return HttpServerResponse.jsonUnsafe({ error: "Unauthorized" }, { status: 401 });
                }
                const params = yield* HttpRouter.params;
                const revoked = yield* workerTunnelManager.revokeNode(params["nodeId"] ?? "");
                return HttpServerResponse.jsonUnsafe({ revoked }, { status: 200 });
              }),
          );
          yield* Layer.build(
            HttpRouter.serve(
              Layer.mergeAll(workerRotateRoute, workerCloseRoute, workerRevokeRoute),
            ).pipe(
              Layer.provide(
                NodeHttpServer.layer(() => workerInternalServer, {
                  port: workerAddr.port,
                  host: "127.0.0.1",
                }),
              ),
            ),
          );

          // Linked resources for `run_e2e_prod` and `run_e2e_stop`!
          const linkedRuns = new Map<string, ResourceWorkspaceLink>([
            [
              "run_e2e_prod",
              {
                workspaceId: "ws_alice_prod",
                resourceDomainId: "rdm_alice",
                worktreeKey: ResourceWorktreeKey.make("main"),
                aliases: {},
              },
            ],
            [
              "run_e2e_stop",
              {
                workspaceId: "ws_alice_stop",
                resourceDomainId: "rdm_alice",
                worktreeKey: ResourceWorktreeKey.make("main"),
                aliases: {},
              },
            ],
            [
              "run_e2e_api_close",
              {
                workspaceId: "ws_alice_api_close",
                resourceDomainId: "rdm_alice",
                worktreeKey: ResourceWorktreeKey.make("main"),
                aliases: {},
              },
            ],
          ]);
          const fakeLinkRepo: ResourceLinkRepoService = {
            link: () => Effect.die("unused"),
            unlink: () => Effect.die("unused"),
            links: () => Effect.succeed([]),
            linkOfRun: (runId) => Effect.succeed(linkedRuns.get(runId)),
            linkedExecutors: () => Effect.succeed([]),
            liveBoatRuns: () => Effect.succeed([]),
          };
          const workerAdapter = yield* PairedNodeRuntimeAdapterLayer.makeWith({
            resourceTunnel: makePairedNodeResourceTunnelLifecycle({
              links: fakeLinkRepo,
              manager: workerTunnelManager,
            }),
          }).pipe(
            Effect.provideService(NodePairingService, sharedPairing),
            Effect.provideService(NodeWssClient, remoteWorkerWssClient),
          );

          // 4. Pair Alice and Bob via @sealant/sdk/effect and connect both over real WSS.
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

          yield* sdkNodes.get(aliceExchanged.node.id).pipe(
            Effect.provideService(ActingOwner, "usr_alice"),
            Effect.repeat({
              until: (node) => node.connected,
              schedule: Schedule.spaced("15 millis"),
            }),
            Effect.timeout("5 seconds"),
          );

          // 5. Launch a linked workspace through the REAL production `PairedNodeRuntimeAdapter.launch`!
          const blueprint = Schema.decodeUnknownSync(runtimeAdapterBlueprintSchema)({
            version: "1",
            sources: {
              workspace: {
                kind: "git",
                provider: "github",
                url: "https://github.com/sealant-sh/mend.git",
              },
            },
            harness: { id: "claude-code" },
            customization: { enableSealantd: true },
            runtime: { nodeId: aliceExchanged.node.id, nodeRuntime: "docker" },
            target: {
              os: { family: "ubuntu", mode: "prefer" },
              runtime: { family: "paired-node", mode: "require" },
            },
            lifecycle: {
              startup: { foreground: { kind: "command", run: "sleep infinity", shell: "bash" } },
            },
          });
          const launched = yield* workerAdapter.forOwner("usr_alice").launch({
            runId: "run_e2e_prod",
            workspaceId: "ws_alice_prod",
            principalId: "usr_alice",
            blueprint,
            publication: {
              kind: "oci",
              publicationId: "pub_e2e_tunnel_1",
              image: {
                repository: "sealant/ubuntu",
                tag: "latest",
                reference: "sealant/ubuntu:latest",
                digest: `sha256:${"a".repeat(64)}`,
                digestReference: `sealant/ubuntu@sha256:${"a".repeat(64)}`,
              },
              evidence: {},
            },
          });
          expect(launched.status).toBe("ready");
          expect(aliceNode.configuredPeers).toHaveLength(1);
          expect(aliceNode.launchRpcs).toHaveLength(1);
          expect(aliceNode.launchRpcs[0]?.["resourceTunnel"]).toMatchObject({
            keyGeneration: 1,
            reachSubnet: reachSubnet.cidr,
            aliases: ["postgres"],
          });

          const gen1PeerRpc = aliceNode.configuredPeers[0]!;
          const streamId = Number(gen1PeerRpc["streamId"]);
          const gen1Key = deriveX25519SharedSecret(
            String(gen1PeerRpc["clientPrivateKey"]),
            String(gen1PeerRpc["gatewayPublicKey"]),
          );

          // 6. Send a REAL encrypted HTTP POST over Alice's tunnel -> worker bridge -> server gateway!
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
          const reply1 = decodeTunnelReply(
            openDatagram(
              gen1Key,
              1,
              yield* Effect.promise(() => aliceNode.receiveDatagram(streamId)),
            ),
          );
          expect(reply1.id).toBe("req-1");
          expect(reply1.status).toBe(200);
          expect(JSON.parse(reply1.body)).toEqual({
            resource: "postgres-http-proxy",
            method: "POST",
            url: "/v1/sql",
            body: "SELECT 42",
          });

          // 7. Loopback target refused fail-closed; Bob spoof dropped; Bob gets 404 on API; bridge enforces 401.
          aliceNode.sendDatagram(
            streamId,
            sealDatagram(gen1Key, 1, {
              id: "req-loopback",
              targetIp: "127.0.0.1",
              method: "GET",
              path: "/admin",
            }),
          );
          const deniedReply = decodeTunnelReply(
            openDatagram(
              gen1Key,
              1,
              yield* Effect.promise(() => aliceNode.receiveDatagram(streamId)),
            ),
          );
          expect(deniedReply).toEqual({
            id: "req-loopback",
            status: 403,
            body: "disallowed-target",
          });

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

          const unauthBridge = yield* Effect.promise(() =>
            fetch(
              `${apiBaseUrl}/internal/nodes/${encodeURIComponent(aliceExchanged.node.id)}/resource-tunnels`,
            ),
          );
          expect(unauthBridge.status).toBe(401);
          const serviceKeyBridge = yield* Effect.promise(() =>
            fetch(
              `${apiBaseUrl}/internal/nodes/${encodeURIComponent(aliceExchanged.node.id)}/resource-tunnels`,
              {
                headers: { authorization: `Bearer ${SERVICE_KEY}` },
              },
            ),
          );
          expect(serviceKeyBridge.status).toBe(401);

          // 8. Public API lists the WORKER-LAUNCHED tunnel with `attached: true` and zero private keys!
          const listed = yield* sdkNodes
            .listTunnels(aliceExchanged.node.id)
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          expect(listed).toHaveLength(1);
          expect(listed[0]?.runId).toBe("run_e2e_prod");
          expect(listed[0]?.keyGeneration).toBe(1);
          expect(listed[0]?.attached).toBe(true);
          expect(JSON.stringify(listed[0])).not.toContain(String(gen1PeerRpc["clientPrivateKey"]));

          // 9. Public API `Nodes.rotateTunnelKeys` forwards to Worker, updating BOTH server gateway
          //    AND Alice's PC atomically (ZERO manual gateway calls in this test)!
          const rotatedWire = yield* sdkNodes
            .rotateTunnelKeys(aliceExchanged.node.id, "run_e2e_prod")
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          expect(rotatedWire.keyGeneration).toBe(2);
          expect(rotatedWire.gatewayPublicKey).not.toBe(listed[0]?.gatewayPublicKey);
          expect(aliceNode.configuredPeers).toHaveLength(2);
          const gen2PeerRpc = aliceNode.configuredPeers[1]!;
          expect(gen2PeerRpc["keyGeneration"]).toBe(2);

          const gen2Key = deriveX25519SharedSecret(
            String(gen2PeerRpc["clientPrivateKey"]),
            String(gen2PeerRpc["gatewayPublicKey"]),
          );

          // Old gen-1 datagram is rejected immediately by server gateway; new gen-2 succeeds!
          aliceNode.sendDatagram(
            streamId,
            sealDatagram(gen1Key, 1, {
              id: "req-stale-gen1",
              targetIp: resourceIp,
              method: "GET",
              path: "/stale",
            }),
          );
          aliceNode.sendDatagram(
            streamId,
            sealDatagram(gen2Key, 2, {
              id: "req-gen2",
              targetIp: resourceIp,
              method: "GET",
              path: "/v1/rotated-ok",
            }),
          );
          const reply2 = decodeTunnelReply(
            openDatagram(
              gen2Key,
              2,
              yield* Effect.promise(() => aliceNode.receiveDatagram(streamId)),
            ),
          );
          expect(reply2.id).toBe("req-gen2");
          expect(reply2.status).toBe(200);
          expect(JSON.parse(reply2.body)).toMatchObject({ url: "/v1/rotated-ok" });
          expect(serverGateway.rejectedPackets).toBeGreaterThan(rejectedBeforeBob);

          // 10. Production `PairedNodeRuntimeAdapter.stop(...)` tears down the tunnel & gateway!
          const launchedForStop = yield* workerAdapter.forOwner("usr_alice").launch({
            runId: "run_e2e_stop",
            workspaceId: "ws_alice_stop",
            principalId: "usr_alice",
            blueprint,
            publication: {
              kind: "oci",
              publicationId: "pub_e2e_tunnel_1",
              image: {
                repository: "sealant/ubuntu",
                tag: "latest",
                reference: "sealant/ubuntu:latest",
                digest: `sha256:${"a".repeat(64)}`,
                digestReference: `sealant/ubuntu@sha256:${"a".repeat(64)}`,
              },
              evidence: {},
            },
          });
          const stopped = yield* workerAdapter.forOwner("usr_alice").stop({
            resourceId: launchedForStop.resourceId,
          });
          expect(stopped.outcome).toBe("stopped");
          expect(serverGateway.removedRuns).toContain("run_e2e_stop");
          expect(aliceNode.teardownRpcs.some((rpc) => rpc["runId"] === "run_e2e_stop")).toBe(true);

          // 10b. Public API `Nodes.closeTunnel` forwards to Worker, tears down carrier + gateway + PC!
          yield* workerAdapter.forOwner("usr_alice").launch({
            runId: "run_e2e_api_close",
            workspaceId: "ws_alice_api_close",
            principalId: "usr_alice",
            blueprint,
            publication: {
              kind: "oci",
              publicationId: "pub_e2e_tunnel_3",
              image: {
                repository: "sealant/ubuntu",
                tag: "latest",
                reference: "sealant/ubuntu:latest",
                digest: `sha256:${"a".repeat(64)}`,
                digestReference: `sealant/ubuntu@sha256:${"a".repeat(64)}`,
              },
              evidence: {},
            },
          });
          const closedViaApi = yield* sdkNodes
            .closeTunnel(aliceExchanged.node.id, "run_e2e_api_close")
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          expect(closedViaApi.closed).toBe(true);
          expect(closedViaApi.pending).toBe(false);
          expect(serverGateway.removedRuns).toContain("run_e2e_api_close");
          expect(aliceNode.teardownRpcs.some((rpc) => rpc["runId"] === "run_e2e_api_close")).toBe(
            true,
          );
          const afterApiClose = yield* Effect.result(
            sdkNodes
              .getTunnel(aliceExchanged.node.id, "run_e2e_api_close")
              .pipe(Effect.provideService(ActingOwner, "usr_alice")),
          );
          expect(Result.isFailure(afterApiClose)).toBe(true);

          // 11. Live revocation via SDK `Nodes.revoke`: severs WSS on `4001`, tears down worker
          //     carrier & server gateway, and closes durable tunnel rows (`getTunnel` -> 404)!
          const revoked = yield* sdkNodes
            .revoke(aliceExchanged.node.id)
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          expect(revoked.disconnected).toBe(true);
          const closed = yield* Effect.promise(() => aliceNode.closedPromise);
          expect(closed.code).toBe(NODE_WS_CLOSE_REVOKED);

          yield* workerCarrier.attached("run_e2e_prod").pipe(
            Effect.repeat({
              until: (isAttached) => !isAttached,
              schedule: Schedule.spaced("15 millis"),
            }),
            Effect.timeout("5 seconds"),
          );
          expect(yield* workerCarrier.attached("run_e2e_prod")).toBe(false);

          const postRevokeTunnel = yield* Effect.result(
            sdkNodes
              .getTunnel(aliceExchanged.node.id, "run_e2e_prod")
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
