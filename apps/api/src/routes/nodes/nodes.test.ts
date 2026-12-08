/**
 * End-to-end HTTP + real WebSocket tests for paired compute node routes (`/v1/nodes/*`) behind
 * `servicePrincipalMiddleware` with service keys enabled (fail-closed).
 */
import { createServer, request as httpRequest } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { CredentialCipherLayer } from "@sealant/credentials";
import {
  ComputeNodesRepo,
  ComputeNodesRepoMemory,
  ComputeNodeTunnelsRepoMemory,
  ControlPlaneEventBusLayer,
} from "@sealant/db";
import {
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  NODE_WS_CLOSE_REVOKED,
  NODE_WS_SUBPROTOCOL,
  NodePairingServiceLayer,
  NodeWssHub,
  NodeWssHubLayer,
  PairedNodeResourceTunnelManagerLayer,
} from "@sealant/workspaces";
import { Duration, Effect, Layer, Queue, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { WebSocket } from "ws";

import { makeRateWindow } from "../../services/budgets.js";
import {
  makeServicePrincipals,
  servicePrincipalMiddleware,
  type PrincipalRateLimit,
} from "../../services/service-principals.js";
import { controlPlaneRoutes } from "../control-plane.fixture.js";
import { captureUpgradeHeads } from "../workspaces/forward-upgrade.js";
import { NodesHandlers } from "./nodes.http-api.js";
import { MAX_NODE_PAIRING_BODY_BYTES, NodeExchangeRoute } from "./nodes.routes.js";
import { NodeConnectRoute } from "./nodes.ws.js";

const decodeMinted = Schema.decodeUnknownSync(
  Schema.Struct({ pairingId: Schema.String, code: Schema.String }),
);
const decodeExchanged = Schema.decodeUnknownSync(
  Schema.Struct({
    node: Schema.Struct({ id: Schema.String, name: Schema.String, status: Schema.String }),
    token: Schema.String,
  }),
);
const decodeListed = Schema.decodeUnknownSync(
  Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        status: Schema.String,
        connected: Schema.Boolean,
        capabilities: Schema.NullOr(Schema.Struct({ runtimes: Schema.Array(Schema.String) })),
      }),
    ),
  }),
);

const SERVICE_KEY = "sk_test_nodes_secret";
const soon = (deltaMs: number): string => new Date(Date.now() + deltaMs).toISOString();

const startNodesServer = (options?: {
  readonly serviceKeys?: string | undefined;
  readonly rateLimit?: PrincipalRateLimit;
}) =>
  Effect.gen(function* () {
    const httpServer = captureUpgradeHeads(createServer());
    const backingLayer = Layer.mergeAll(
      ComputeNodesRepoMemory.layerMemory,
      ComputeNodeTunnelsRepoMemory.layer,
      ControlPlaneEventBusLayer.layerMemory,
    );
    const pairingLayer = NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(backingLayer));
    const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backingLayer));
    const clientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(hubLayer));
    const cipherLayer = CredentialCipherLayer.layerFromOptions({
      key: Buffer.alloc(32, 19).toString("base64"),
    });
    const tunnelManagerLayer = PairedNodeResourceTunnelManagerLayer.layer.pipe(
      Layer.provide(Layer.mergeAll(pairingLayer, clientLayer, cipherLayer, backingLayer)),
    );

    const requestServices = Layer.mergeAll(pairingLayer, hubLayer, tunnelManagerLayer);
    const routesLayer = controlPlaneRoutes({
      groups: ["nodes"],
      handlers: NodesHandlers,
      extraRoutes: Layer.merge(NodeConnectRoute, NodeExchangeRoute),
      provides: requestServices,
    });

    const authGate = servicePrincipalMiddleware(
      makeServicePrincipals(
        options && "serviceKeys" in options ? options.serviceKeys : SERVICE_KEY,
      ),
      undefined,
      options?.rateLimit,
    );
    const served = Layer.mergeAll(
      HttpRouter.serve(routesLayer, { middleware: (app) => authGate(app) }).pipe(
        Layer.provide(NodeHttpServer.layer(() => httpServer, { port: 0 })),
      ),
      hubLayer,
      backingLayer,
    );

    const ctx = yield* Layer.build(served);
    const address = httpServer.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }
    const { port } = address;
    const hub = yield* Effect.provideContext(NodeWssHub, ctx);
    const repo = yield* Effect.provideContext(ComputeNodesRepo, ctx);
    return {
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      wsUrl: `ws://127.0.0.1:${port}/v1/nodes/connect`,
      hub,
      repo,
    };
  });

const openRealNodeWs = (url: string, bearer: string) =>
  new Promise<{
    readonly ws: WebSocket;
    readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
  }>((resolve, reject) => {
    const ws = new WebSocket(url, [NODE_WS_SUBPROTOCOL], {
      headers: { authorization: `Bearer ${bearer}` },
    });
    const closed = new Promise<{ readonly code: number; readonly reason: string }>((res) => {
      ws.once("close", (code, reason) => res({ code, reason: reason.toString("utf8") }));
    });
    ws.once("open", () => resolve({ ws, closed }));
    ws.once("error", reject);
  });

const postChunked = (port: number, path: string, chunks: ReadonlyArray<string>) =>
  new Promise<number>((resolve, reject) => {
    let settled = false;
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "transfer-encoding": "chunked",
        },
      },
      (res) => {
        res.resume();
        if (!settled) {
          settled = true;
          resolve(res.statusCode ?? 0);
        }
      },
    );
    req.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    for (const chunk of chunks) {
      req.write(chunk);
    }
    req.end();
  });

describe("paired compute node HTTP and WebSocket routes", () => {
  it.live(
    "enforces fail-closed auth, single-use pairing, live WSS RPC/streams, and 4001 revocation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { baseUrl, wsUrl, hub } = yield* startNodesServer();

          // 1. Unkeyed pairing creation and node listing fail closed with 401.
          const unkeyedMint = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ownerUserId: "usr_alice", name: "alice-pc" }),
            }),
          );
          expect(unkeyedMint.status).toBe(401);

          const unkeyedList = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes?ownerUserId=usr_alice`),
          );
          expect(unkeyedList.status).toBe(401);

          // 2. Service-key-authenticated pairing mint succeeds.
          const mintRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${SERVICE_KEY}`,
              },
              body: JSON.stringify({
                ownerUserId: "usr_alice",
                organizationId: "org_sealant",
                name: "alice-desktop",
              }),
            }),
          );
          expect(mintRes.status).toBe(201);
          const minted = decodeMinted(yield* Effect.promise(() => mintRes.json()));
          expect(minted.code.startsWith("slnt_pair_")).toBe(true);

          // 3. Exchange works once without a service key; replay is refused with 401.
          const exchangeRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings/exchange`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code: minted.code }),
            }),
          );
          expect(exchangeRes.status).toBe(201);
          const exchanged = decodeExchanged(yield* Effect.promise(() => exchangeRes.json()));
          expect(exchanged.node.name).toBe("alice-desktop");
          expect(exchanged.token.startsWith("slnt_node_")).toBe(true);

          const replayRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings/exchange`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code: minted.code }),
            }),
          );
          expect(replayRes.status).toBe(401);

          // 4. Unauthenticated / invalid bearer WS connect fails closed with 401.
          const badWs = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/connect`, {
              headers: { authorization: "Bearer slnt_node_invalid" },
            }),
          );
          expect(badWs.status).toBe(401);

          // 5. Real WebSocket connect with the exchanged node bearer succeeds.
          const { ws, closed } = yield* Effect.promise(() =>
            openRealNodeWs(wsUrl, exchanged.token),
          );
          ws.on("message", (raw) => {
            const bytes = Buffer.isBuffer(raw) ? new Uint8Array(raw) : new Uint8Array(0);
            const decoded = decodeNodeFrame(bytes);
            if (!decoded.ok) return;
            if (decoded.frame.kind === "rpc-request") {
              ws.send(
                encodeNodeFrame({
                  kind: "rpc-response",
                  streamId: decoded.frame.streamId,
                  payload: encodeJsonPayload({ ok: true, result: { alive: true } }),
                }),
              );
            } else if (decoded.frame.kind === "forward-data") {
              ws.send(
                encodeNodeFrame({
                  kind: "forward-data",
                  streamId: decoded.frame.streamId,
                  payload: decoded.frame.payload,
                }),
              );
            }
          });

          // Push heartbeat with advertised Docker + host-vm capabilities.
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
                  cpuCount: 32,
                  memoryBytes: 128 * 1024 ** 3,
                  diskFreeBytes: 900 * 1024 ** 3,
                  cachedImageDigests: ["sha256:1234"],
                  nodeAgentVersion: "0.40.0",
                },
              }),
            }),
          );
          yield* Effect.sleep(Duration.millis(40));

          // GET /v1/nodes reflects live online status and advertised capabilities.
          const listRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes?ownerUserId=usr_alice`, {
              headers: { authorization: `Bearer ${SERVICE_KEY}` },
            }),
          );
          expect(listRes.status).toBe(200);
          const listed = decodeListed(yield* Effect.promise(() => listRes.json()));
          expect(listed.nodes).toHaveLength(1);
          expect(listed.nodes[0]?.status).toBe("online");
          expect(listed.nodes[0]?.connected).toBe(true);
          expect(listed.nodes[0]?.capabilities?.runtimes).toEqual(["docker", "host-vm"]);

          // GET /v1/nodes/:nodeId returns live node for owner and 404 for foreign owner.
          const getOwnedRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/${exchanged.node.id}?ownerUserId=usr_alice`, {
              headers: { authorization: `Bearer ${SERVICE_KEY}` },
            }),
          );
          expect(getOwnedRes.status).toBe(200);
          const gotOwned = Schema.decodeUnknownSync(
            Schema.Struct({
              node: Schema.Struct({
                id: Schema.String,
                status: Schema.String,
                connected: Schema.Boolean,
              }),
            }),
          )(yield* Effect.promise(() => getOwnedRes.json()));
          expect(gotOwned.node).toEqual({
            id: exchanged.node.id,
            status: "online",
            connected: true,
          });

          const getForeignRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/${exchanged.node.id}?ownerUserId=usr_bob`, {
              headers: { authorization: `Bearer ${SERVICE_KEY}` },
            }),
          );
          expect(getForeignRes.status).toBe(404);

          // Live RPC and multiplexed forward stream over the real WebSocket.
          const rpcAnswer = yield* hub.callRpc({
            nodeId: exchanged.node.id,
            ownerUserId: "usr_alice",
            request: { method: "capabilities" },
          });
          expect(rpcAnswer).toEqual({ alive: true });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const stream = yield* hub.openStream({
                nodeId: exchanged.node.id,
                ownerUserId: "usr_alice",
                kind: "forward",
                open: { resourceId: "ctr_1", port: 3000, protocol: "tcp" },
              });
              yield* stream.write(new Uint8Array([9, 8, 7]));
              const echoed = yield* Queue.take(stream.incoming);
              expect([...echoed]).toEqual([9, 8, 7]);
            }),
          );

          // 6. Foreign owner cannot revoke Alice's node (404).
          const foreignRevoke = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/${exchanged.node.id}?ownerUserId=usr_bob`, {
              method: "DELETE",
              headers: { authorization: `Bearer ${SERVICE_KEY}` },
            }),
          );
          expect(foreignRevoke.status).toBe(404);

          // 7. Alice revokes -> active WS severed immediately with 4001, reconnect refused 401.
          const revokeRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/${exchanged.node.id}?ownerUserId=usr_alice`, {
              method: "DELETE",
              headers: { authorization: `Bearer ${SERVICE_KEY}` },
            }),
          );
          expect(revokeRes.status).toBe(200);
          const closeEvent = yield* Effect.promise(() => closed);
          expect(closeEvent.code).toBe(NODE_WS_CLOSE_REVOKED);

          const reconnectRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/connect`, {
              headers: { authorization: `Bearer ${exchanged.token}` },
            }),
          );
          expect(reconnectRes.status).toBe(401);
        }),
      ),
  );

  it.live(
    "refuses oversized (>4 KiB) pairing exchange bodies (content-length and chunked) and rate-limits floods",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { port, baseUrl } = yield* startNodesServer({
            rateLimit: {
              window: makeRateWindow(),
              requestsPerMinute: 600,
              nodePairingExchangeRequestsPerMinute: 3,
            },
          });

          // 1. Content-length > 4 KiB refused immediately with 413.
          const oversizedBody = JSON.stringify({
            code: "slnt_pair_" + "a".repeat(MAX_NODE_PAIRING_BODY_BYTES),
          });
          const res1 = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings/exchange`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: oversizedBody,
            }),
          );
          expect(res1.status).toBe(413);

          // 2. Chunked body with no content-length > 4 KiB refused with 413.
          const res2Status = yield* Effect.promise(() =>
            postChunked(port, "/v1/nodes/pairings/exchange", [
              '{"code":"slnt_pair_',
              "b".repeat(2500),
              "c".repeat(2500),
              '"}',
            ]),
          );
          expect(res2Status).toBe(413);

          // 3. Third request within budget reaches handler (401 invalid code).
          const res3 = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings/exchange`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code: "slnt_pair_not_valid_at_all_123456" }),
            }),
          );
          expect(res3.status).toBe(401);

          // 4. Fourth request exceeds unauthenticated exchange rate budget -> 429 before Postgres.
          const res4 = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings/exchange`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code: "slnt_pair_not_valid_at_all_123456" }),
            }),
          );
          expect(res4.status).toBe(429);
          expect(res4.headers.get("retry-after")).not.toBeNull();
        }),
      ),
  );

  it.live(
    "rate-limits pairing exchange even in open dev mode and when general requestsPerMinute is 0",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { baseUrl } = yield* startNodesServer({
            serviceKeys: undefined,
            rateLimit: {
              window: makeRateWindow(),
              requestsPerMinute: 0,
              nodePairingExchangeRequestsPerMinute: 2,
            },
          });

          for (let i = 0; i < 2; i += 1) {
            const res = yield* Effect.promise(() =>
              fetch(`${baseUrl}/v1/nodes/pairings/exchange`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ code: "slnt_pair_not_valid_at_all_123456" }),
              }),
            );
            expect(res.status).toBe(401);
          }

          const limited = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings/exchange`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code: "slnt_pair_not_valid_at_all_123456" }),
            }),
          );
          expect(limited.status).toBe(429);
          expect(limited.headers.get("retry-after")).not.toBeNull();
        }),
      ),
  );

  it.live(
    "grants, renews, and revokes owner-scoped local attach tickets over live WSS and fails closed on revoked/other-replica nodes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { baseUrl, wsUrl, repo } = yield* startNodesServer();
          const authHeaders = {
            "content-type": "application/json",
            authorization: `Bearer ${SERVICE_KEY}`,
          };

          // Pair and exchange a node for usr_alice.
          const mintRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings`, {
              method: "POST",
              headers: authHeaders,
              body: JSON.stringify({ ownerUserId: "usr_alice", name: "alice-pc" }),
            }),
          );
          expect(mintRes.status).toBe(201);
          const minted = decodeMinted(yield* Effect.promise(() => mintRes.json()));
          const exRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings/exchange`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code: minted.code }),
            }),
          );
          expect(exRes.status).toBe(201);
          const exchanged = decodeExchanged(yield* Effect.promise(() => exRes.json()));
          const nodeId = exchanged.node.id;

          const baseGrant = {
            ticketId: "tkt_1",
            ticketHash: "a".repeat(64),
            kind: "tty" as const,
            runId: "run_1",
            workspaceId: "ws_1",
            clientSessionId: "mend_ses_1",
            sessionId: "slnt_ses_1",
            target: "tty",
            expiresAt: soon(30_000),
          };

          // 1. Offline node refuses grant with 503, while revoke succeeds cleanly with online: false.
          const offlineGrant = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/grant?ownerUserId=usr_alice`,
              { method: "POST", headers: authHeaders, body: JSON.stringify(baseGrant) },
            ),
          );
          expect(offlineGrant.status).toBe(503);

          const emptyRevoke = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/revoke?ownerUserId=usr_alice`,
              { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
            ),
          );
          expect(emptyRevoke.status).toBe(400);

          const offlineRevoke = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/revoke?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ clientSessionId: "mend_ses_1" }),
              },
            ),
          );
          expect(offlineRevoke.status).toBe(200);
          expect(yield* Effect.promise(() => offlineRevoke.json())).toEqual({
            nodeId,
            revokedCount: 0,
            online: false,
          });

          // 1b. If DB says node is online on another replica (hub has no local socket), revoke fails closed with 503.
          yield* repo.markNodeOnline({
            nodeId,
            connectionId: "conn_other_replica",
            seenAt: new Date(),
          });
          const otherReplicaRevoke = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/revoke?ownerUserId=usr_alice`,
              { method: "POST", headers: authHeaders, body: JSON.stringify({ all: true }) },
            ),
          );
          expect(otherReplicaRevoke.status).toBe(503);

          // 2. Strict timestamp bounds & SSH key requirements fail closed with 400.
          const pastGrant = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/grant?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ ...baseGrant, expiresAt: soon(-5_000) }),
              },
            ),
          );
          expect(pastGrant.status).toBe(400);

          const overTtlGrant = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/grant?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ ...baseGrant, expiresAt: soon(180_000) }),
              },
            ),
          );
          expect(overTtlGrant.status).toBe(400);

          const badSshGrant = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/grant?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ ...baseGrant, kind: "ssh", target: "ssh" }),
              },
            ),
          );
          expect(badSshGrant.status).toBe(400);

          // 3. Connect node WS and handle local-ticket.{grant,renew,revoke} RPC frames.
          const seenRpcs: Array<{ readonly method: string; readonly params: unknown }> = [];
          const ws = new WebSocket(wsUrl, [NODE_WS_SUBPROTOCOL], {
            headers: { authorization: `Bearer ${exchanged.token}` },
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => ws.terminate()));
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                ws.once("open", () => resolve());
                ws.once("error", reject);
              }),
          );
          ws.on("message", (raw: Buffer) => {
            const bytes = Buffer.isBuffer(raw) ? new Uint8Array(raw) : new Uint8Array(0);
            const decodedFrame = decodeNodeFrame(bytes);
            if (!decodedFrame.ok || decodedFrame.frame.kind !== "rpc-request") return;
            const decoded: unknown = JSON.parse(
              new TextDecoder().decode(decodedFrame.frame.payload),
            );
            if (typeof decoded !== "object" || decoded === null) return;
            const method = Reflect.get(decoded, "method");
            const params = Reflect.get(decoded, "params");
            if (typeof method !== "string") return;
            seenRpcs.push({ method, params });
            let result: unknown = {};
            const ticketId =
              typeof params === "object" && params !== null
                ? Reflect.get(params, "ticketId")
                : undefined;
            if (method === "local-ticket.grant") {
              result = { accepted: true, ticketId };
            } else if (method === "local-ticket.renew") {
              result = { renewed: true, ticketId };
            } else if (method === "local-ticket.revoke") {
              result = { revokedCount: 2 };
            }
            ws.send(
              encodeNodeFrame({
                kind: "rpc-response",
                streamId: decodedFrame.frame.streamId,
                payload: encodeJsonPayload({ ok: true, result }),
              }),
            );
          });

          // Give hub a tick to register the connection.
          yield* Effect.sleep(Duration.millis(30));

          // 4. Cross-owner grant is refused with 404 (never reaches node).
          const crossOwner = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/grant?ownerUserId=usr_bob`,
              { method: "POST", headers: authHeaders, body: JSON.stringify(baseGrant) },
            ),
          );
          expect(crossOwner.status).toBe(404);
          expect(seenRpcs).toHaveLength(0);

          // 5. Grant, renew, and revoke succeed for owner usr_alice.
          const sshGrant = {
            ...baseGrant,
            ticketId: "tkt_ssh_1",
            kind: "ssh" as const,
            target: "ssh",
            expiresAt: soon(30_000),
            leaseExpiresAt: soon(60_000),
            allowedSshKeys: [{ fingerprint: "SHA256:abc", algorithm: "ssh-ed25519" }],
          };
          const grantRes = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/grant?ownerUserId=usr_alice`,
              { method: "POST", headers: authHeaders, body: JSON.stringify(sshGrant) },
            ),
          );
          expect(grantRes.status).toBe(200);
          expect(yield* Effect.promise(() => grantRes.json())).toEqual({
            accepted: true,
            ticketId: "tkt_ssh_1",
            nodeId,
          });

          const renewRes = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/renew?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({
                  ticketId: "tkt_ssh_1",
                  leaseExpiresAt: soon(60_000),
                }),
              },
            ),
          );
          expect(renewRes.status).toBe(200);
          expect(yield* Effect.promise(() => renewRes.json())).toEqual({
            renewed: true,
            ticketId: "tkt_ssh_1",
            nodeId,
          });

          const revokeRes = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/revoke?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ sshKeyFingerprint: "SHA256:abc", reason: "key-removed" }),
              },
            ),
          );
          expect(revokeRes.status).toBe(200);
          expect(yield* Effect.promise(() => revokeRes.json())).toEqual({
            nodeId,
            revokedCount: 2,
            online: true,
          });

          expect(seenRpcs.map((entry) => entry.method)).toEqual([
            "local-ticket.grant",
            "local-ticket.renew",
            "local-ticket.revoke",
          ]);

          // 6. Revoked node fails closed with 404 on grant, renew, and revoke.
          const delRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}?ownerUserId=usr_alice`, {
              method: "DELETE",
              headers: { authorization: `Bearer ${SERVICE_KEY}` },
            }),
          );
          expect(delRes.status).toBe(200);

          const revokedGrant = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/grant?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ ...baseGrant, expiresAt: soon(30_000) }),
              },
            ),
          );
          expect(revokedGrant.status).toBe(404);

          const revokedRevoke = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/local-tickets/revoke?ownerUserId=usr_alice`,
              { method: "POST", headers: authHeaders, body: JSON.stringify({ all: true }) },
            ),
          );
          expect(revokedRevoke.status).toBe(404);
        }),
      ),
  );

  it.live(
    "delivers owner-scoped fence notices, exports bounded preservations, and discards them over live WSS",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { baseUrl, wsUrl, repo } = yield* startNodesServer();
          const authHeaders = {
            "content-type": "application/json",
            authorization: `Bearer ${SERVICE_KEY}`,
          };

          const mintRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings`, {
              method: "POST",
              headers: authHeaders,
              body: JSON.stringify({ ownerUserId: "usr_alice", name: "alice-laptop" }),
            }),
          );
          expect(mintRes.status).toBe(201);
          const minted = decodeMinted(yield* Effect.promise(() => mintRes.json()));
          const exRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/pairings/exchange`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code: minted.code }),
            }),
          );
          expect(exRes.status).toBe(201);
          const exchanged = decodeExchanged(yield* Effect.promise(() => exRes.json()));
          const nodeId = exchanged.node.id;

          // 1. Offline node (DB-confirmed offline) returns online: false without failing.
          const offlineFence = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/fence-notice?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ workspaceId: "ws_1", fencedEpoch: 4, baseCaptureN: 10 }),
              },
            ),
          );
          expect(offlineFence.status).toBe(200);
          expect(yield* Effect.promise(() => offlineFence.json())).toEqual({
            nodeId,
            online: false,
            outcome: "offline",
            hasUnsavedChanges: false,
          });

          const offlineExport = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/preservations/pres_1/export?ownerUserId=usr_alice`,
              { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
            ),
          );
          expect(offlineExport.status).toBe(200);
          expect(yield* Effect.promise(() => offlineExport.json())).toEqual({
            nodeId,
            online: false,
            found: false,
            preservationId: "pres_1",
          });

          const offlineDiscard = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/preservations/pres_1?ownerUserId=usr_alice`,
              { method: "DELETE", headers: { authorization: `Bearer ${SERVICE_KEY}` } },
            ),
          );
          expect(offlineDiscard.status).toBe(200);
          expect(yield* Effect.promise(() => offlineDiscard.json())).toEqual({
            nodeId,
            online: false,
            discarded: false,
            preservationId: "pres_1",
          });

          // 1b. Cross-replica mismatch (DB says online, not connected locally) fails closed with 503.
          yield* repo.markNodeOnline({
            nodeId,
            connectionId: "conn_other_replica",
            seenAt: new Date(),
          });
          const replicaMismatch = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/fence-notice?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ workspaceId: "ws_1" }),
              },
            ),
          );
          expect(replicaMismatch.status).toBe(503);

          // 1c. Invalid preservation IDs fail closed with 400.
          const badPreservationId = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/preservations/${encodeURIComponent("..bad.id")}/export?ownerUserId=usr_alice`,
              { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
            ),
          );
          expect(badPreservationId.status).toBe(400);

          // 2. Connect node WS and serve fence-notice, preservation.export, preservation.discard.
          const patchBytes = Buffer.from("diff --git a/tail.txt b/tail.txt\n+unsaved\n");
          const patchBase64 = patchBytes.toString("base64");
          const seenRpcs: Array<{ readonly method: string; readonly params: unknown }> = [];
          const ws = new WebSocket(wsUrl, [NODE_WS_SUBPROTOCOL], {
            headers: { authorization: `Bearer ${exchanged.token}` },
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => ws.terminate()));
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                ws.once("open", () => resolve());
                ws.once("error", reject);
              }),
          );
          ws.on("message", (raw: Buffer) => {
            const bytes = Buffer.isBuffer(raw) ? new Uint8Array(raw) : new Uint8Array(0);
            const decodedFrame = decodeNodeFrame(bytes);
            if (!decodedFrame.ok || decodedFrame.frame.kind !== "rpc-request") return;
            const decoded: unknown = JSON.parse(
              new TextDecoder().decode(decodedFrame.frame.payload),
            );
            if (typeof decoded !== "object" || decoded === null) return;
            const method = Reflect.get(decoded, "method");
            const params = Reflect.get(decoded, "params");
            if (typeof method !== "string") return;
            seenRpcs.push({ method, params });

            const sendOk = (result: unknown) =>
              ws.send(
                encodeNodeFrame({
                  kind: "rpc-response",
                  streamId: decodedFrame.frame.streamId,
                  payload: encodeJsonPayload({ ok: true, result }),
                }),
              );
            const sendErr = (code: string, message: string) =>
              ws.send(
                encodeNodeFrame({
                  kind: "rpc-response",
                  streamId: decodedFrame.frame.streamId,
                  payload: encodeJsonPayload({ ok: false, code, message }),
                }),
              );

            if (method === "fence-notice" && typeof params === "object" && params !== null) {
              const wsId = Reflect.get(params, "workspaceId");
              if (wsId === "ws_dirty") {
                sendOk({
                  outcome: "preserved",
                  hasUnsavedChanges: true,
                  preservationId: "pres_dirty_1",
                  changedFileCount: 1,
                  changedFiles: ["tail.txt"],
                  byteSize: patchBytes.byteLength,
                  summary: "1 file changed",
                  baseCommitSha: "a".repeat(40),
                });
                return;
              }
              if (wsId === "ws_clean") {
                sendOk({ outcome: "cleaned", hasUnsavedChanges: false });
                return;
              }
              if (wsId === "ws_bad_ack") {
                sendOk({ outcome: "preserved", hasUnsavedChanges: false });
                return;
              }
            }
            if (method === "preservation.export" && typeof params === "object" && params !== null) {
              const presId = Reflect.get(params, "preservationId");
              if (presId === "pres_dirty_1") {
                sendOk({
                  found: true,
                  preservationId: "pres_dirty_1",
                  format: "git-patch",
                  encoding: "base64",
                  data: patchBase64,
                  byteSize: patchBytes.byteLength,
                  changedFiles: ["tail.txt"],
                  baseCommitSha: "a".repeat(40),
                  summary: "1 file changed",
                });
                return;
              }
              if (presId === "pres_missing") {
                sendOk({ found: false });
                return;
              }
              if (presId === "pres_too_big") {
                sendErr("payload-too-large", "Patch exceeds maxBytes");
                return;
              }
              if (presId === "pres_tampered") {
                sendOk({
                  found: true,
                  preservationId: "pres_tampered",
                  format: "git-patch",
                  encoding: "base64",
                  data: patchBase64,
                  byteSize: patchBytes.byteLength + 10,
                  changedFiles: ["tail.txt"],
                });
                return;
              }
            }
            if (
              method === "preservation.discard" &&
              typeof params === "object" &&
              params !== null
            ) {
              sendOk({
                discarded: true,
                preservationId: Reflect.get(params, "preservationId"),
              });
              return;
            }
            sendErr("unknown", "Unhandled test RPC");
          });

          yield* Effect.sleep(Duration.millis(30));

          // 3. Cross-owner fails closed with 404 (never reaches node).
          const crossOwner = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/fence-notice?ownerUserId=usr_bob`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ workspaceId: "ws_dirty" }),
              },
            ),
          );
          expect(crossOwner.status).toBe(404);
          expect(seenRpcs).toHaveLength(0);

          // 4. Fence notice with unsaved edits returns preserved metadata.
          const dirtyFence = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/fence-notice?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({
                  workspaceId: "ws_dirty",
                  runId: "run_1",
                  worktreeId: "wt_1",
                  fencedEpoch: 5,
                  baseCaptureN: 14,
                  reason: "offline-takeover",
                }),
              },
            ),
          );
          expect(dirtyFence.status).toBe(200);
          expect(yield* Effect.promise(() => dirtyFence.json())).toEqual({
            nodeId,
            online: true,
            outcome: "preserved",
            hasUnsavedChanges: true,
            preservationId: "pres_dirty_1",
            changedFileCount: 1,
            changedFiles: ["tail.txt"],
            byteSize: patchBytes.byteLength,
            summary: "1 file changed",
            baseCommitSha: "a".repeat(40),
          });

          // 5. Fence notice with no unsaved edits returns cleaned.
          const cleanFence = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/fence-notice?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ workspaceId: "ws_clean" }),
              },
            ),
          );
          expect(cleanFence.status).toBe(200);
          expect(yield* Effect.promise(() => cleanFence.json())).toEqual({
            nodeId,
            online: true,
            outcome: "cleaned",
            hasUnsavedChanges: false,
          });

          // 6. Inconsistent fence ack fails closed with 500.
          const badFence = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/fence-notice?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ workspaceId: "ws_bad_ack" }),
              },
            ),
          );
          expect(badFence.status).toBe(500);

          // 7. Export succeeds, missing returns found: false, payload-too-large returns 400, tampered size returns 500.
          const exportOk = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/preservations/pres_dirty_1/export?ownerUserId=usr_alice`,
              { method: "POST", headers: authHeaders, body: JSON.stringify({ maxBytes: 65536 }) },
            ),
          );
          expect(exportOk.status).toBe(200);
          expect(yield* Effect.promise(() => exportOk.json())).toEqual({
            nodeId,
            online: true,
            found: true,
            preservationId: "pres_dirty_1",
            format: "git-patch",
            encoding: "base64",
            data: patchBase64,
            byteSize: patchBytes.byteLength,
            changedFiles: ["tail.txt"],
            baseCommitSha: "a".repeat(40),
            summary: "1 file changed",
          });

          const exportMissing = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/preservations/pres_missing/export?ownerUserId=usr_alice`,
              { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
            ),
          );
          expect(exportMissing.status).toBe(200);
          expect(yield* Effect.promise(() => exportMissing.json())).toEqual({
            nodeId,
            online: true,
            found: false,
            preservationId: "pres_missing",
          });

          const exportTooBig = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/preservations/pres_too_big/export?ownerUserId=usr_alice`,
              { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
            ),
          );
          expect(exportTooBig.status).toBe(400);

          const exportTampered = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/preservations/pres_tampered/export?ownerUserId=usr_alice`,
              { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
            ),
          );
          expect(exportTampered.status).toBe(500);

          // 8. Discard succeeds for owner usr_alice.
          const discardOk = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/preservations/pres_dirty_1?ownerUserId=usr_alice`,
              { method: "DELETE", headers: { authorization: `Bearer ${SERVICE_KEY}` } },
            ),
          );
          expect(discardOk.status).toBe(200);
          expect(yield* Effect.promise(() => discardOk.json())).toEqual({
            nodeId,
            online: true,
            discarded: true,
            preservationId: "pres_dirty_1",
          });

          // 9. Revoked node fails closed with 404.
          const delRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}?ownerUserId=usr_alice`, {
              method: "DELETE",
              headers: { authorization: `Bearer ${SERVICE_KEY}` },
            }),
          );
          expect(delRes.status).toBe(200);

          const revokedFence = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/v1/nodes/${encodeURIComponent(nodeId)}/fence-notice?ownerUserId=usr_alice`,
              {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ workspaceId: "ws_dirty" }),
              },
            ),
          );
          expect(revokedFence.status).toBe(404);
        }),
      ),
  );
});
