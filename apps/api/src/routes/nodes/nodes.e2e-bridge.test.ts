/**
 * End-to-end integration test across all three processes of the paired-node architecture
 * (ADR 0030, SLNT-1583):
 * - Real `@sealant/sdk/effect` `Nodes` client & `buildCreateWorkspaceRequest({ nodeId, runtime: "docker" })`
 * - Real API HTTP/WS server (`NodesHandlers`, `NodeExchangeRoute`, `NodeConnectRoute`,
 *   `NodeInternalBridgeRoutes`, `NodeImagesRoute` backed by `NodeImageSourceRemote`) behind
 *   `servicePrincipalMiddleware`
 * - Worker-side `PairedNodeRuntimeAdapter` wired over `NodeWssHubRemote` + authoritative
 *   `ownerResolver`, plus `selectRuntimeAdapter`
 * - Worker-side internal OCI image server (`/internal/nodes/images/:digest/{manifest,archive}`)
 * - Real `ws` WebSocket test node handling `launch`, `control-data` duplex echo, `runtime-exit`
 *   event propagation over SSE, two-phase `stop`, and authenticated OCI image pulls
 */
import { createServer } from "node:http";
import { Readable } from "node:stream";

import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { CredentialCipherLayer } from "@sealant/credentials";
import {
  ComputeNodesRepo,
  ComputeNodesRepoMemory,
  ComputeNodeTunnelsRepoMemory,
  ControlPlaneEventBusLayer,
} from "@sealant/db";
import { ActingOwner, Nodes, NodesLayer, SealantConfigLayer } from "@sealant/sdk/effect";
import {
  decodeJsonPayload,
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  formatPairedNodeResourceId,
  INTERNAL_NODE_BRIDGE_HEADER,
  isStrictSha256Digest,
  NODE_WS_SUBPROTOCOL,
  NodeImageNotFoundError,
  NodeImageSource,
  NodeImageSourceLayer,
  NodeImageSourceRemote,
  NodePairingService,
  NodePairingServiceLayer,
  NodeWssClientRemote,
  NodeWssHubLayer,
  PairedNodeResourceTunnelManagerLayer,
  PairedNodeRuntimeAdapter,
  PairedNodeRuntimeAdapterLayer,
  runtimeAdapterBlueprintSchema,
  selectRuntimeAdapter,
  type RuntimeAdapterExitEvent,
} from "@sealant/workspaces";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Queue,
  Redacted,
  Result,
  Schema,
} from "effect";
import { FetchHttpClient, HttpRouter, HttpServerResponse } from "effect/http";
import { WebSocket, WebSocketServer } from "ws";

import {
  makeServicePrincipals,
  servicePrincipalMiddleware,
} from "../../services/service-principals.js";
import { controlPlaneRoutes } from "../control-plane.fixture.js";
import { captureUpgradeHeads } from "../workspaces/forward-upgrade.js";
import { NodesHandlers } from "./nodes.http-api.js";
import { NodeImagesRoute } from "./nodes.images.js";
import { MAX_INTERNAL_RPC_BODY_BYTES, NodeInternalBridgeRoutes } from "./nodes.internal.js";
import { NodeExchangeRoute } from "./nodes.routes.js";
import { NodeConnectRoute } from "./nodes.ws.js";

const SERVICE_KEY = "sk_e2e_paired_nodes_secret";
const INTERNAL_BRIDGE_TOKEN = "bridge_e2e_internal_token_secret";
const AUTHORIZED_DIGEST = `sha256:${"e".repeat(64)}`;
const UNAUTHORIZED_DIGEST = `sha256:${"f".repeat(64)}`;
const ARCHIVE_BYTES = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]);

const decodeRpcReq = Schema.decodeUnknownSync(
  Schema.Struct({
    method: Schema.String,
    params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeExchanged = Schema.decodeUnknownSync(
  Schema.Struct({
    node: Schema.Struct({ id: Schema.String, name: Schema.String }),
    token: Schema.String,
  }),
);

const openRealNodeWs = (url: string, bearer: string) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, [NODE_WS_SUBPROTOCOL], {
      headers: { authorization: `Bearer ${bearer}` },
    });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });

/** Starts a loopback worker internal image server matching `apps/worker/src/workers/node-images/layer.ts`. */
const startWorkerImageServer = (expectedToken: string) =>
  Effect.gen(function* () {
    const httpServer = createServer();
    let inspectCalls = 0;
    const imageSourceLayer = NodeImageSourceLayer.layerFromOptions({
      inspectDockerImage: async (digest) => {
        inspectCalls += 1;
        return digest === AUTHORIZED_DIGEST
          ? {
              digest,
              mediaType: "application/x-tar",
              os: "linux",
              architecture: "amd64",
              sizeBytes: ARCHIVE_BYTES.byteLength,
            }
          : null;
      },
      spawnDockerSave: () => ({
        stdout: Readable.from([ARCHIVE_BYTES]),
        waitExit: () => Promise.resolve({ code: 0, stderr: "" }),
        kill: () => {},
      }),
    });

    const authOk = (header: string | undefined) => header?.trim() === expectedToken;
    const manifestRoute = HttpRouter.add(
      "GET",
      "/internal/nodes/images/:digest/manifest",
      (request) =>
        Effect.gen(function* () {
          if (!authOk(request.headers[INTERNAL_NODE_BRIDGE_HEADER])) {
            return HttpServerResponse.jsonUnsafe({ error: "Unauthorized" }, { status: 401 });
          }
          const params = yield* HttpRouter.params;
          const digest = decodeURIComponent(params["digest"] ?? "");
          if (!isStrictSha256Digest(digest)) {
            return HttpServerResponse.jsonUnsafe({ error: "BadDigest" }, { status: 400 });
          }
          const source = yield* NodeImageSource;
          const res = yield* Effect.result(source.inspectImage(digest));
          if (Result.isFailure(res)) {
            return HttpServerResponse.jsonUnsafe(
              { error: "NotFound" },
              { status: res.failure instanceof NodeImageNotFoundError ? 404 : 500 },
            );
          }
          return HttpServerResponse.jsonUnsafe(res.success, { status: 200 });
        }),
    );
    const archiveRoute = HttpRouter.add(
      "GET",
      "/internal/nodes/images/:digest/archive",
      (request) =>
        Effect.gen(function* () {
          if (!authOk(request.headers[INTERNAL_NODE_BRIDGE_HEADER])) {
            return HttpServerResponse.jsonUnsafe({ error: "Unauthorized" }, { status: 401 });
          }
          const params = yield* HttpRouter.params;
          const digest = decodeURIComponent(params["digest"] ?? "");
          if (!isStrictSha256Digest(digest)) {
            return HttpServerResponse.jsonUnsafe({ error: "BadDigest" }, { status: 400 });
          }
          const source = yield* NodeImageSource;
          const res = yield* Effect.result(source.streamImageArchive(digest));
          if (Result.isFailure(res)) {
            return HttpServerResponse.jsonUnsafe(
              { error: "NotFound" },
              { status: res.failure instanceof NodeImageNotFoundError ? 404 : 500 },
            );
          }
          return HttpServerResponse.stream(res.success, {
            status: 200,
            contentType: "application/x-tar",
          });
        }),
    );

    const routes = Layer.merge(manifestRoute, archiveRoute).pipe(
      HttpRouter.provideRequest(imageSourceLayer),
    );
    yield* Layer.build(
      HttpRouter.serve(routes).pipe(
        Layer.provide(NodeHttpServer.layer(() => httpServer, { port: 0, host: "127.0.0.1" })),
      ),
    );
    const address = httpServer.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected worker image server TCP address");
    }
    return {
      baseUrl: `http://127.0.0.1:${address.port}`,
      getInspectCalls: () => inspectCalls,
    };
  });

describe("paired-node E2E worker <-> API <-> connected WebSocket node bridge", () => {
  it.live(
    "runs full SDK pair -> WS connect -> worker remote adapter lifecycle/duplex/SSE -> API->worker image proxy",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // 1. Start the worker's internal OCI image server.
          const workerImages = yield* startWorkerImageServer(INTERNAL_BRIDGE_TOKEN);

          // 2. Start the real API HTTP/WS server with remote image source + internal bridge routes.
          const httpServer = captureUpgradeHeads(createServer());
          // Build the shared storage/pairing once so API and Worker share one state (as Postgres does).
          const sharedRepo = yield* ComputeNodesRepoMemory.makeMemoryWith({
            authorizedDigests: [{ ownerUserId: "usr_alice", digest: AUTHORIZED_DIGEST }],
          });
          const sharedRepoLayer = Layer.succeed(ComputeNodesRepo, sharedRepo);
          const sharedPairing = yield* NodePairingServiceLayer.make.pipe(
            Effect.provideService(ComputeNodesRepo, sharedRepo),
          );
          const pairingLayer = Layer.succeed(NodePairingService, sharedPairing);
          const backingLayer = Layer.mergeAll(
            sharedRepoLayer,
            ComputeNodeTunnelsRepoMemory.layer,
            ControlPlaneEventBusLayer.layerMemory,
          );
          const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backingLayer));
          const hubClientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(hubLayer));
          const cipherLayer = CredentialCipherLayer.layerFromOptions({
            key: Buffer.alloc(32, 23).toString("base64"),
          });
          const tunnelManagerLayer = PairedNodeResourceTunnelManagerLayer.layer.pipe(
            Layer.provide(Layer.mergeAll(pairingLayer, hubClientLayer, cipherLayer, backingLayer)),
          );
          const remoteImageSourceLayer = NodeImageSourceRemote.layer({
            baseUrl: workerImages.baseUrl,
            internalToken: Redacted.make(INTERNAL_BRIDGE_TOKEN),
          });

          const requestServices = Layer.mergeAll(
            sharedRepoLayer,
            pairingLayer,
            hubLayer,
            remoteImageSourceLayer,
            tunnelManagerLayer,
          );
          const extraRoutes = Layer.mergeAll(
            NodeConnectRoute,
            NodeExchangeRoute,
            NodeImagesRoute,
            NodeInternalBridgeRoutes,
          );
          const routesLayer = controlPlaneRoutes({
            groups: ["nodes"],
            handlers: NodesHandlers,
            extraRoutes,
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
            throw new Error("Expected API TCP address");
          }
          const apiBaseUrl = `http://127.0.0.1:${address.port}`;
          const wsUrl = `ws://127.0.0.1:${address.port}/v1/nodes/connect`;

          // 3. Internal bridge routes fail closed without the dedicated internal bridge token,
          //    and refuse a regular service key (strict token separation).
          const unauthBridge = yield* Effect.promise(() =>
            fetch(`${apiBaseUrl}/internal/nodes/node_any/connection`),
          );
          expect(unauthBridge.status).toBe(401);
          const serviceKeyOnBridge = yield* Effect.promise(() =>
            fetch(`${apiBaseUrl}/internal/nodes/node_any/connection`, {
              headers: { authorization: `Bearer ${SERVICE_KEY}` },
            }),
          );
          expect(serviceKeyOnBridge.status).toBe(401);

          // 4. Pair a node using the real @sealant/sdk/effect Nodes client!
          const sdkLayer = NodesLayer.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                SealantConfigLayer.layer({
                  baseUrl: apiBaseUrl,
                  apiKey: Redacted.make(SERVICE_KEY),
                  ownerUserId: "usr_alice",
                }),
                FetchHttpClient.layer,
              ),
            ),
          );

          const paired = yield* Effect.gen(function* () {
            const nodes = yield* Nodes;
            return yield* nodes
              .pair({ name: "alice-e2e-pc" })
              .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          }).pipe(Effect.provide(sdkLayer));

          const exchangeRes = yield* Effect.promise(() =>
            fetch(`${apiBaseUrl}/v1/nodes/pairings/exchange`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code: paired.code }),
            }),
          );
          expect(exchangeRes.status).toBe(201);
          const exchanged = decodeExchanged(yield* Effect.promise(() => exchangeRes.json()));
          const nodeId = exchanged.node.id;

          // 5. Connect a real WebSocket test node to the API.
          const ws = yield* Effect.acquireRelease(
            Effect.promise(() => openRealNodeWs(wsUrl, exchanged.token)),
            (socket) =>
              Effect.sync(() => {
                if (socket.readyState === WebSocket.OPEN) socket.close(1000, "test done");
              }),
          );

          const observedRpcs: Array<{
            readonly method: string;
            readonly params?: Readonly<Record<string, unknown>> | undefined;
          }> = [];
          ws.on("message", (raw) => {
            const bytes = Buffer.isBuffer(raw) ? new Uint8Array(raw) : new Uint8Array(0);
            const decoded = decodeNodeFrame(bytes);
            if (!decoded.ok) return;
            const frame = decoded.frame;
            if (frame.kind === "rpc-request") {
              const req = decodeRpcReq(decodeJsonPayload(frame.payload));
              observedRpcs.push({ method: req.method, params: req.params });
              if (req.method === "launch") {
                ws.send(
                  encodeNodeFrame({
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({
                      ok: true,
                      result: {
                        resourceId: "ctr_e2e_1",
                        reference: `sealant/ubuntu@${AUTHORIZED_DIGEST}`,
                        status: "ready",
                      },
                    }),
                  }),
                );
              } else if (req.method === "stop") {
                ws.send(
                  encodeNodeFrame({
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({ ok: true, result: { outcome: "stopped" } }),
                  }),
                );
              }
            } else if (frame.kind === "control-data") {
              ws.send(
                encodeNodeFrame({
                  kind: "control-data",
                  streamId: frame.streamId,
                  payload: frame.payload,
                }),
              );
            }
          });

          ws.send(
            encodeNodeFrame({
              kind: "event",
              streamId: 0,
              payload: encodeJsonPayload({
                type: "heartbeat",
                capabilities: {
                  runtimes: ["docker", "host-vm"],
                  os: "linux",
                  arch: "x86_64",
                  cpuCount: 16,
                  memoryBytes: 64 * 1024 ** 3,
                  diskFreeBytes: 500 * 1024 ** 3,
                  cachedImageDigests: [],
                  nodeAgentVersion: "0.40.0",
                },
              }),
            }),
          );
          yield* Effect.sleep(Duration.millis(40));

          // SDK Nodes.list() sees the live connected node.
          const listed = yield* Effect.gen(function* () {
            const nodes = yield* Nodes;
            return yield* nodes.list().pipe(Effect.provideService(ActingOwner, "usr_alice"));
          }).pipe(Effect.provide(sdkLayer));
          expect(listed).toHaveLength(1);
          expect(listed[0]?.connected).toBe(true);

          // 6. Build the Worker-side PairedNodeRuntimeAdapter over NodeWssClientRemote (exactly like
          //    apps/worker/src/workers/workspaces/targets/layer.ts!).
          const expectedResourceId = formatPairedNodeResourceId(nodeId, "ctr_e2e_1");
          const workerClientLayer = NodeWssClientRemote.layer({
            baseUrl: apiBaseUrl,
            internalToken: Redacted.make(INTERNAL_BRIDGE_TOKEN),
          });
          const workerAdapterLayer = PairedNodeRuntimeAdapterLayer.layerWith({
            ownerResolver: ({ resourceId, runId }) =>
              Effect.succeed(
                resourceId === expectedResourceId || runId === "run_e2e_1"
                  ? "usr_alice"
                  : undefined,
              ),
          }).pipe(Layer.provide(Layer.merge(pairingLayer, workerClientLayer)));

          const workerPaired = yield* Effect.provide(PairedNodeRuntimeAdapter, workerAdapterLayer);

          // 7. Run real `selectRuntimeAdapter` + remote `launch` + `openControlChannel` + `watchExits` + two-phase `stop`!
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
            runtime: { nodeId, nodeRuntime: "docker" },
            target: {
              os: { family: "ubuntu", mode: "prefer" },
              runtime: { family: "paired-node", mode: "require" },
            },
            lifecycle: {
              startup: { foreground: { kind: "command", run: "sleep infinity", shell: "bash" } },
            },
          });
          const selected = selectRuntimeAdapter({
            blueprint,
            adapters: [workerPaired.adapter],
            defaultAdapterId: "docker",
          });
          expect(selected.adapterId).toBe("paired-node");

          // Subscribe to runtime-exit events over the SSE internal bridge before launching.
          const exitQueue = yield* Queue.unbounded<RuntimeAdapterExitEvent>();
          yield* workerPaired.adapter.watchExits!({
            onExit: (event) => {
              Queue.offerUnsafe(exitQueue, event);
            },
          });
          yield* Effect.sleep(Duration.millis(50));

          const launched = yield* workerPaired.adapter.launch({
            runId: "run_e2e_1",
            principalId: "usr_alice",
            blueprint: selected.blueprint,
            publication: {
              kind: "oci",
              publicationId: "pub_e2e_1",
              image: {
                repository: "sealant/ubuntu",
                tag: "latest",
                reference: "sealant/ubuntu:latest",
                digest: AUTHORIZED_DIGEST,
                digestReference: `sealant/ubuntu@${AUTHORIZED_DIGEST}`,
              },
              evidence: {},
            },
          });
          expect(launched.adapter).toBe("paired-node");
          expect(launched.resourceId).toBe(expectedResourceId);

          // Open a real control Duplex over the Worker -> API WS internal stream bridge -> real WS node!
          const duplex = yield* workerPaired.openControlChannel({
            nodeId,
            ownerUserId: "usr_alice",
            resourceId: "ctr_e2e_1",
            runId: "run_e2e_1",
          });
          const echoed = yield* Effect.promise(
            () =>
              new Promise<Uint8Array>((resolve, reject) => {
                duplex.once("data", (chunk: Buffer) => resolve(new Uint8Array(chunk)));
                duplex.once("error", reject);
                duplex.write(new Uint8Array([10, 20, 30, 40]));
              }),
          );
          expect([...echoed]).toEqual([10, 20, 30, 40]);

          // Ordered, lossless multi-frame stream across Worker <-> API <-> WS node (64 frames * 1 KiB).
          const frameCount = 64;
          const frameSize = 1024;
          const burstPayload = new Uint8Array(frameCount * frameSize);
          for (let i = 0; i < frameCount; i += 1) {
            burstPayload.fill(i & 0xff, i * frameSize, (i + 1) * frameSize);
          }
          const receivedBurst = yield* Effect.promise(
            () =>
              new Promise<Uint8Array>((resolve, reject) => {
                const chunks: Array<Buffer> = [];
                let total = 0;
                const onData = (chunk: Buffer) => {
                  chunks.push(chunk);
                  total += chunk.byteLength;
                  if (total >= burstPayload.byteLength) {
                    duplex.off("data", onData);
                    resolve(new Uint8Array(Buffer.concat(chunks)));
                  }
                };
                duplex.on("data", onData);
                duplex.once("error", reject);
                duplex.once("end", () => {
                  if (total < burstPayload.byteLength) {
                    reject(
                      new Error(
                        `Duplex ended early after ${String(total)}/${String(burstPayload.byteLength)} bytes`,
                      ),
                    );
                  }
                });
                for (let i = 0; i < frameCount; i += 1) {
                  duplex.write(burstPayload.subarray(i * frameSize, (i + 1) * frameSize));
                }
              }),
          );
          expect([...receivedBurst]).toEqual([...burstPayload]);

          // Oversized internal RPC body (> MAX_INTERNAL_RPC_BODY_BYTES) is rejected with 413.
          const oversizedRpc = yield* Effect.promise(() =>
            fetch(`${apiBaseUrl}/internal/nodes/${encodeURIComponent(nodeId)}/rpc`, {
              method: "POST",
              headers: {
                [INTERNAL_NODE_BRIDGE_HEADER]: INTERNAL_BRIDGE_TOKEN,
                "content-type": "application/json",
              },
              body: Buffer.alloc(MAX_INTERNAL_RPC_BODY_BYTES + 16, 0x20),
            }),
          );
          expect(oversizedRpc.status).toBe(413);

          // Emit runtime-exit from the connected WS node -> arrives at Worker via SSE bridge!
          ws.send(
            encodeNodeFrame({
              kind: "event",
              streamId: 0,
              payload: encodeJsonPayload({
                type: "runtime-exit",
                resourceId: "ctr_e2e_1",
                state: "exited",
                exitCode: 0,
              }),
            }),
          );
          const exitEvent = yield* Queue.take(exitQueue).pipe(Effect.timeout(Duration.seconds(5)));
          expect(exitEvent.resourceId).toBe(expectedResourceId);
          expect(exitEvent.result).toEqual({ state: "exited", exitCode: 0 });

          // Two-phase stop through unbound worker adapter using authoritative ownerResolver.
          yield* workerPaired.adapter.stop({ resourceId: expectedResourceId, phase: "end" });
          yield* workerPaired.adapter.stop({ resourceId: expectedResourceId, phase: "remove" });
          expect(
            observedRpcs.filter((r) => r.method === "stop").map((r) => r.params?.["phase"]),
          ).toEqual(["end", "remove"]);

          // 8. Node pulls authorized OCI image manifest & archive from API -> proxied to Worker image server!
          const manifestRes = yield* Effect.promise(() =>
            fetch(
              `${apiBaseUrl}/v1/nodes/images/${encodeURIComponent(AUTHORIZED_DIGEST)}/manifest`,
              {
                headers: { authorization: `Bearer ${exchanged.token}` },
              },
            ),
          );
          expect(manifestRes.status).toBe(200);
          expect(yield* Effect.promise(() => manifestRes.json())).toMatchObject({
            digest: AUTHORIZED_DIGEST,
            sizeBytes: ARCHIVE_BYTES.byteLength,
          });

          const archiveRes = yield* Effect.promise(() =>
            fetch(
              `${apiBaseUrl}/v1/nodes/images/${encodeURIComponent(AUTHORIZED_DIGEST)}/archive`,
              {
                headers: { authorization: `Bearer ${exchanged.token}` },
              },
            ),
          );
          expect(archiveRes.status).toBe(200);
          const pulledBytes = new Uint8Array(yield* Effect.promise(() => archiveRes.arrayBuffer()));
          expect([...pulledBytes]).toEqual([...ARCHIVE_BYTES]);

          // Unauthorized digest is refused 404 by API BEFORE contacting the worker image server.
          const inspectCallsBefore = workerImages.getInspectCalls();
          const unauthDigestRes = yield* Effect.promise(() =>
            fetch(
              `${apiBaseUrl}/v1/nodes/images/${encodeURIComponent(UNAUTHORIZED_DIGEST)}/manifest`,
              {
                headers: { authorization: `Bearer ${exchanged.token}` },
              },
            ),
          );
          expect(unauthDigestRes.status).toBe(404);
          expect(workerImages.getInspectCalls()).toBe(inspectCallsBefore);
        }),
      ),
  );

  it.live(
    "drains all 200 frames in exact order before EOF on immediate clean close (both directions)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const totalFrames = 200;
          const expectedSequence = Array.from({ length: totalFrames }, (_, i) => i);

          // Direction 1 (API -> Worker NodeWssClientRemote): peer sends 200 numbered frames and
          // closes cleanly immediately; slow reader drains all 200 before observing EOF.
          const wss = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<WebSocketServer>((resolve, reject) => {
                  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
                  server.once("listening", () => resolve(server));
                  server.once("error", reject);
                }),
            ),
            (server) => Effect.sync(() => server.close()),
          );
          wss.on("connection", (socket) => {
            socket.once("message", () => {
              socket.send(JSON.stringify({ ok: true, streamId: 1 }));
              for (let i = 0; i < totalFrames; i += 1) {
                socket.send(new Uint8Array([(i >> 8) & 0xff, i & 0xff]), { binary: true });
              }
              socket.close(1000, "eof");
            });
          });
          const address = wss.address();
          if (address === null || typeof address === "string") {
            throw new Error("Expected TCP address");
          }

          const client = yield* NodeWssClientRemote.make({
            baseUrl: `http://127.0.0.1:${address.port}`,
            internalToken: Redacted.make(INTERNAL_BRIDGE_TOKEN),
          });
          const stream = yield* client.openStream({
            nodeId: "node_bp",
            ownerUserId: "usr_alice",
            kind: "control",
            open: { resourceId: "ctr_bp", runId: "run_bp" },
          });

          // Slow reader waits until all 200 frames + clean close have arrived on the socket.
          yield* Effect.sleep(Duration.millis(80));

          const receivedFromApi: Array<number> = [];
          for (let i = 0; i < totalFrames; i += 1) {
            const chunk = yield* Queue.take(stream.incoming).pipe(
              Effect.timeout(Duration.seconds(5)),
            );
            receivedFromApi.push(((chunk[0] ?? 0) << 8) | (chunk[1] ?? 0));
          }
          expect(receivedFromApi).toEqual(expectedSequence);
          const eofExit = yield* Queue.take(stream.incoming).pipe(
            Effect.timeout(Duration.seconds(5)),
            Effect.exit,
          );
          expect(Exit.isFailure(eofExit)).toBe(true);
          if (Exit.isFailure(eofExit)) {
            expect(Cause.isDone(Cause.squash(eofExit.cause))).toBe(true);
          }

          // Direction 2 (Worker -> API NodeInternalBridgeRoutes -> Connected Node): worker sends
          // 200 numbered frames and closes cleanly immediately while node writes are slow; API
          // flushes all 200 frames to the node in order BEFORE sending `control-close`.
          const httpServer = captureUpgradeHeads(createServer());
          const sharedRepo = yield* ComputeNodesRepoMemory.makeMemory;
          const sharedRepoLayer = Layer.succeed(ComputeNodesRepo, sharedRepo);
          const sharedPairing = yield* NodePairingServiceLayer.make.pipe(
            Effect.provideService(ComputeNodesRepo, sharedRepo),
          );
          const backingLayer = Layer.mergeAll(
            sharedRepoLayer,
            ComputeNodeTunnelsRepoMemory.layer,
            ControlPlaneEventBusLayer.layerMemory,
          );
          const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backingLayer));
          const requestServices = Layer.mergeAll(
            sharedRepoLayer,
            Layer.succeed(NodePairingService, sharedPairing),
            hubLayer,
          );
          const routesLayer = Layer.merge(NodeConnectRoute, NodeInternalBridgeRoutes).pipe(
            HttpRouter.provideRequest(requestServices),
          );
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
          const apiAddr = httpServer.address();
          if (apiAddr === null || typeof apiAddr === "string") {
            throw new Error("Expected API TCP address");
          }

          const minted = yield* sharedPairing.createPairing({
            ownerUserId: "usr_alice",
            name: "drain-node",
          });
          const exchanged = yield* sharedPairing.exchangePairing({ code: minted.code });
          const nodeWs = yield* Effect.acquireRelease(
            Effect.promise(() =>
              openRealNodeWs(
                `ws://127.0.0.1:${apiAddr.port}/v1/nodes/connect`,
                Redacted.value(exchanged.token),
              ),
            ),
            (socket) =>
              Effect.sync(() => {
                if (socket.readyState === WebSocket.OPEN) socket.close(1000, "done");
              }),
          );

          const nodeReceived: Array<number> = [];
          const nodeClosed = yield* Deferred.make<void>();
          nodeWs.on("message", (raw) => {
            const bytes = Buffer.isBuffer(raw) ? new Uint8Array(raw) : new Uint8Array(0);
            const decoded = decodeNodeFrame(bytes);
            if (!decoded.ok) return;
            if (decoded.frame.kind === "control-data") {
              nodeReceived.push(
                ((decoded.frame.payload[0] ?? 0) << 8) | (decoded.frame.payload[1] ?? 0),
              );
            } else if (decoded.frame.kind === "control-close") {
              Deferred.doneUnsafe(nodeClosed, Exit.void);
            }
          });
          yield* Effect.sleep(Duration.millis(40));

          // Connect raw worker bridge WS, open control stream, burst 200 frames, and close cleanly right away.
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                const bridgeWs = new WebSocket(
                  `ws://127.0.0.1:${apiAddr.port}/internal/nodes/${encodeURIComponent(exchanged.node.id)}/streams`,
                  { headers: { [INTERNAL_NODE_BRIDGE_HEADER]: INTERNAL_BRIDGE_TOKEN } },
                );
                bridgeWs.once("error", reject);
                bridgeWs.once("open", () => {
                  bridgeWs.send(
                    JSON.stringify({
                      ownerUserId: "usr_alice",
                      kind: "control",
                      open: { resourceId: "ctr_drain", runId: "run_drain" },
                    }),
                  );
                });
                bridgeWs.once("message", () => {
                  for (let i = 0; i < totalFrames; i += 1) {
                    bridgeWs.send(new Uint8Array([(i >> 8) & 0xff, i & 0xff]), { binary: true });
                  }
                  bridgeWs.close(1000, "eof");
                  resolve();
                });
              }),
          );

          yield* Deferred.await(nodeClosed).pipe(Effect.timeout(Duration.seconds(5)));
          expect(nodeReceived).toEqual(expectedSequence);
        }),
      ),
  );
});
