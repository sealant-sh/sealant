/**
 * Internal worker <-> API node hub bridge routes (ADR 0030, SLNT-1583):
 * - `GET /internal/nodes/:nodeId/connection`: live connection snapshot from `NodeWssHub`.
 * - `POST /internal/nodes/:nodeId/rpc`: forwards an owner-scoped RPC to the connected node.
 * - `GET /internal/nodes/events`: SSE stream of `NodeHubEventEnvelope`s for worker exit reconciliation.
 * - `GET /internal/nodes/:nodeId/streams`: WebSocket bridge opening a multiplexed `control`/`forward`
 *   stream on `NodeWssHub` and relaying raw binary frames bidirectionally.
 *
 * Strictly gated by `CurrentPrincipal.kind === "internal-node-bridge"` (verified fail-closed in
 * `servicePrincipalMiddleware` AND re-checked here).
 */
import { NodeHttpServerRequest } from "@effect/platform-node";
import { logFailure, servicesOf } from "@sealant/observability";
import {
  NODE_MAX_FRAME_PAYLOAD_BYTES,
  NODE_RESOURCE_TUNNEL_QUEUE_CAPACITY,
  NODE_STREAM_MAX_PENDING_BYTES,
  NODE_STREAM_QUEUE_CAPACITY,
  NODE_WS_CLOSE_REPLACED,
  NODE_WS_CLOSE_REVOKED,
  NodeOfflineError,
  NodeOwnershipError,
  NodeRpcError,
  NodeRpcTimeoutError,
  NodeStreamClosedError,
  NodeWssHub,
  RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES,
  nodeControlOpenSchema,
  nodeForwardOpenSchema,
  nodeRpcRequestSchema,
  type NodeHubEventEnvelope,
} from "@sealant/workspaces";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Option,
  Queue,
  Result,
  Schema,
  Stream,
} from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { WebSocketServer } from "ws";

import { CurrentPrincipal } from "../../services/service-principals.js";
import { acceptWebSocket, boundedSend, keepAlive, WebSocketLiveness } from "../web-sockets.js";
import { upgradeHeadOf } from "../workspaces/forward-upgrade.js";
import { readBoundedJsonBody } from "./nodes.routes.js";

/** Maximum body size accepted on `/internal/nodes/:nodeId/rpc` (matches 4 MiB node frame cap). */
export const MAX_INTERNAL_RPC_BODY_BYTES = NODE_MAX_FRAME_PAYLOAD_BYTES;

const bridgeSockets = new WebSocketServer({
  noServer: true,
  clientTracking: false,
  perMessageDeflate: false,
  maxPayload: NODE_MAX_FRAME_PAYLOAD_BYTES,
});

const rpcBridgeBodySchema = Schema.Struct({
  ownerUserId: Schema.NonEmptyString,
  organizationId: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
  request: nodeRpcRequestSchema,
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
const decodeRpcBody = Schema.decodeUnknownOption(rpcBridgeBodySchema);

const streamOpenBridgeSchema = Schema.Union([
  Schema.Struct({
    ownerUserId: Schema.NonEmptyString,
    organizationId: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
    kind: Schema.Literal("control"),
    open: nodeControlOpenSchema,
  }),
  Schema.Struct({
    ownerUserId: Schema.NonEmptyString,
    organizationId: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
    kind: Schema.Literal("forward"),
    open: nodeForwardOpenSchema,
  }),
]);
const decodeStreamOpen = Schema.decodeUnknownOption(streamOpenBridgeSchema);

const resourceTunnelOpenBridgeSchema = Schema.Struct({
  ownerUserId: Schema.NonEmptyString,
  organizationId: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
  streamId: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(0x7fff_ffff)),
  ),
});
const decodeResourceTunnelOpen = Schema.decodeUnknownOption(resourceTunnelOpenBridgeSchema);

const resourceTunnelReserveBridgeSchema = Schema.Struct({
  ownerUserId: Schema.NonEmptyString,
  organizationId: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
});
const decodeResourceTunnelReserve = Schema.decodeUnknownOption(resourceTunnelReserveBridgeSchema);

const isSensitiveTunnelRpcMethod = (method: string): boolean =>
  method === "resource-tunnel.configure" || method === "resource-tunnel.teardown";

const requireInternalPrincipal = Effect.gen(function* () {
  const principal = yield* CurrentPrincipal;
  return principal.kind === "internal-node-bridge";
});

const unauthorized = () =>
  HttpServerResponse.jsonUnsafe(
    { error: "UnauthorizedError", message: "Internal node bridge credentials required." },
    { status: 401 },
  );

const ConnectionRoute = HttpRouter.add("GET", "/internal/nodes/:nodeId/connection", () =>
  Effect.gen(function* () {
    if (!(yield* requireInternalPrincipal)) return unauthorized();
    const params = yield* HttpRouter.params;
    const nodeId = params["nodeId"] ?? "";
    if (nodeId.length === 0) {
      return HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Missing nodeId." },
        { status: 400 },
      );
    }
    const hub = yield* NodeWssHub;
    const snap = yield* hub.connectionInfo(nodeId);
    if (snap === undefined) {
      return HttpServerResponse.jsonUnsafe({ connected: false }, { status: 200 });
    }
    return HttpServerResponse.jsonUnsafe(
      {
        connected: true,
        snapshot: {
          nodeId: snap.nodeId,
          ownerUserId: snap.ownerUserId,
          scope: snap.scope,
          organizationId: snap.organizationId,
          connectedAt: snap.connectedAt.toISOString(),
          lastHeartbeatAt: snap.lastHeartbeatAt.toISOString(),
          capabilities: snap.capabilities,
        },
      },
      { status: 200 },
    );
  }),
);

const RpcRoute = HttpRouter.add("POST", "/internal/nodes/:nodeId/rpc", (request) =>
  Effect.gen(function* () {
    if (!(yield* requireInternalPrincipal)) return unauthorized();
    const params = yield* HttpRouter.params;
    const nodeId = params["nodeId"] ?? "";
    if (nodeId.length === 0) {
      return HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Missing nodeId." },
        { status: 400 },
      );
    }
    const boundedBody = yield* readBoundedJsonBody(request, MAX_INTERNAL_RPC_BODY_BYTES);
    if (!boundedBody.ok) {
      if (boundedBody.reason === "too-large") {
        return HttpServerResponse.jsonUnsafe(
          { error: "PayloadTooLargeError", message: "Internal node RPC body exceeds size limit." },
          { status: 413, headers: { connection: "close" } },
        );
      }
      return HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Request body must be valid JSON." },
        { status: 400 },
      );
    }
    const decoded = decodeRpcBody(boundedBody.value);
    if (Option.isNone(decoded)) {
      return HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Invalid internal node RPC payload." },
        { status: 400 },
      );
    }
    const hub = yield* NodeWssHub;
    const rpcResult = yield* Effect.result(
      hub.callRpc({
        nodeId,
        ownerUserId: decoded.value.ownerUserId,
        ...(decoded.value.organizationId == null
          ? {}
          : { organizationId: decoded.value.organizationId }),
        request: decoded.value.request,
        ...(decoded.value.timeoutMs === undefined
          ? {}
          : { timeout: Duration.millis(decoded.value.timeoutMs) }),
      }),
    );
    if (Result.isFailure(rpcResult)) {
      const err = rpcResult.failure;
      if (err instanceof NodeOwnershipError) {
        return HttpServerResponse.jsonUnsafe(
          { code: "ownership", message: err.message },
          { status: 403 },
        );
      }
      if (err instanceof NodeOfflineError) {
        return HttpServerResponse.jsonUnsafe(
          { code: "offline", message: err.message },
          { status: 503 },
        );
      }
      if (err instanceof NodeRpcTimeoutError) {
        return HttpServerResponse.jsonUnsafe(
          { code: "timeout", message: err.message },
          { status: 504 },
        );
      }
      if (err instanceof NodeRpcError) {
        // Never echo free-text node diagnostics OR node-controlled codes from sensitive tunnel
        // RPCs across the internal bridge (prevents reflecting `clientPrivateKey` into HTTP errors).
        const sensitive = isSensitiveTunnelRpcMethod(decoded.value.request.method);
        return HttpServerResponse.jsonUnsafe(
          {
            code: sensitive ? "tunnel-rpc-failed" : err.code,
            message: sensitive
              ? "Paired compute node rejected the resource tunnel RPC."
              : err.message,
          },
          { status: 502 },
        );
      }
      return HttpServerResponse.jsonUnsafe(
        { code: "stream_closed", message: err.reason },
        { status: 502 },
      );
    }
    return HttpServerResponse.jsonUnsafe({ result: rpcResult.success }, { status: 200 });
  }),
);

const encoder = new TextEncoder();
const keepAlivePing = encoder.encode(": ping\n\n");

const EventsRoute = HttpRouter.add("GET", "/internal/nodes/events", () =>
  Effect.gen(function* () {
    if (!(yield* requireInternalPrincipal)) return unauthorized();
    const hub = yield* NodeWssHub;
    const queue = yield* Effect.acquireRelease(Queue.sliding<NodeHubEventEnvelope>(256), (q) =>
      Queue.shutdown(q),
    );
    yield* hub.subscribeEvents((envelope) =>
      Effect.sync(() => {
        Queue.offerUnsafe(queue, envelope);
      }),
    );
    const events = Stream.fromQueue(queue).pipe(
      Stream.map((envelope) => encoder.encode(`data: ${JSON.stringify(envelope)}\n\n`)),
    );
    const pings = Stream.tick(Duration.seconds(15)).pipe(
      Stream.drop(1),
      Stream.map(() => keepAlivePing),
    );
    return HttpServerResponse.stream(Stream.merge(events, pings), {
      status: 200,
      contentType: "text/event-stream",
      headers: {
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }),
);

const StreamsRoute = HttpRouter.add("GET", "/internal/nodes/:nodeId/streams", (request) =>
  Effect.gen(function* () {
    if (!(yield* requireInternalPrincipal)) return unauthorized();
    const params = yield* HttpRouter.params;
    const nodeId = params["nodeId"] ?? "";
    if (nodeId.length === 0) {
      return HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Missing nodeId." },
        { status: 400 },
      );
    }
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    const head = upgradeHeadOf(incoming);
    if (head === undefined) {
      return HttpServerResponse.text("Open this internal stream bridge as a WebSocket.", {
        status: 426,
        headers: { upgrade: "websocket" },
      });
    }

    const hub = yield* NodeWssHub;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const ws = yield* acceptWebSocket(bridgeSockets, incoming, head);
        const closedDeferred = yield* Deferred.make<void>();
        const firstMessage = yield* Deferred.make<string, "closed">();

        const onInitialMessage = (data: unknown, isBinary: boolean) => {
          ws.pause();
          if (isBinary) {
            Deferred.doneUnsafe(firstMessage, Exit.fail("closed" as const));
            return;
          }
          const text = Buffer.isBuffer(data)
            ? data.toString("utf8")
            : typeof data === "string"
              ? data
              : "";
          Deferred.doneUnsafe(firstMessage, Exit.succeed(text));
        };
        const onClose = () => {
          Deferred.doneUnsafe(firstMessage, Exit.fail("closed" as const));
          Deferred.doneUnsafe(closedDeferred, Exit.void);
        };
        ws.once("message", onInitialMessage);
        ws.once("close", onClose);
        ws.once("error", onClose);
        ws.resume();

        const initialText = yield* Deferred.await(firstMessage).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(10),
            orElse: () => Effect.fail("closed" as const),
          }),
          Effect.result,
        );
        if (Result.isFailure(initialText)) {
          ws.close(1002, "missing open frame");
          return HttpServerResponse.empty();
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(initialText.success);
        } catch {
          ws.send(JSON.stringify({ ok: false, code: "bad_request", message: "Invalid JSON." }));
          ws.close(1002, "invalid json");
          return HttpServerResponse.empty();
        }
        const openReq = decodeStreamOpen(parsedJson);
        if (Option.isNone(openReq)) {
          ws.send(
            JSON.stringify({
              ok: false,
              code: "bad_request",
              message: "Invalid stream open payload.",
            }),
          );
          ws.close(1002, "invalid open");
          return HttpServerResponse.empty();
        }

        const opened = yield* Effect.result(
          hub.openStream(
            openReq.value.kind === "control"
              ? {
                  nodeId,
                  ownerUserId: openReq.value.ownerUserId,
                  ...(openReq.value.organizationId == null
                    ? {}
                    : { organizationId: openReq.value.organizationId }),
                  kind: "control",
                  open: openReq.value.open,
                }
              : {
                  nodeId,
                  ownerUserId: openReq.value.ownerUserId,
                  ...(openReq.value.organizationId == null
                    ? {}
                    : { organizationId: openReq.value.organizationId }),
                  kind: "forward",
                  open: openReq.value.open,
                },
          ),
        );
        if (Result.isFailure(opened)) {
          const err = opened.failure;
          const code =
            err instanceof NodeOwnershipError
              ? "ownership"
              : err instanceof NodeOfflineError
                ? "offline"
                : "stream_closed";
          const message = err instanceof NodeStreamClosedError ? err.reason : err.message;
          ws.send(JSON.stringify({ ok: false, code, message }));
          ws.close(1008, code);
          return HttpServerResponse.empty();
        }

        const stream = opened.success;
        const liveness = yield* WebSocketLiveness;
        yield* keepAlive(ws, liveness.pingEvery);
        const sendToWorker = boundedSend(ws, liveness);
        ws.send(JSON.stringify({ ok: true, streamId: stream.streamId }));

        // Single ordered bounded queue + single writer fiber for worker -> node frames, with
        // lossless pause/resume backpressure and fail-closed overflow cap (no per-message fibers).
        const outboundToNode = yield* Queue.bounded<Uint8Array, Cause.Done>(
          NODE_STREAM_QUEUE_CAPACITY,
        );
        const overflowFibers = yield* FiberSet.make<void, never>();
        const runOverflow = yield* FiberSet.runtime(overflowFibers)().pipe(
          Effect.updateContext(servicesOf<never>),
        );
        const overflow: Array<Uint8Array> = [];
        let overflowBytes = 0;
        let drainingOverflow = false;
        let inboundFailed = false;
        let workerClosed = false;

        const failInbound = (code: number, reason: string) => {
          if (inboundFailed) return;
          inboundFailed = true;
          overflow.length = 0;
          overflowBytes = 0;
          ws.close(code, reason);
          Queue.endUnsafe(outboundToNode);
        };

        const isInboundFailed = () => inboundFailed;
        const drainOverflow = Effect.gen(function* () {
          try {
            while (!isInboundFailed() && overflow.length > 0) {
              const next = overflow.shift();
              if (next === undefined) break;
              overflowBytes = Math.max(0, overflowBytes - next.byteLength);
              yield* Queue.offer(outboundToNode, next);
            }
          } finally {
            drainingOverflow = false;
            if (!isInboundFailed() && overflow.length === 0) {
              if (workerClosed) {
                Queue.endUnsafe(outboundToNode);
              } else if (ws.readyState === 1) {
                ws.resume();
              }
            }
          }
        }).pipe(
          Effect.onError(() => Effect.sync(() => failInbound(1011, "bridge inbound closed"))),
          Effect.ignoreCause,
        );

        ws.once("close", () => {
          workerClosed = true;
          if (!drainingOverflow && overflow.length === 0) {
            Queue.endUnsafe(outboundToNode);
          }
        });
        ws.once("error", () => {
          inboundFailed = true;
          overflow.length = 0;
          overflowBytes = 0;
          Queue.endUnsafe(outboundToNode);
        });

        ws.on("message", (data, isBinary) => {
          if (inboundFailed || workerClosed) return;
          if (!isBinary) {
            failInbound(1002, "unexpected text frame on binary stream");
            return;
          }
          const bytes = Buffer.isBuffer(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(0);
          const copy = new Uint8Array(bytes);
          if (
            !drainingOverflow &&
            overflow.length === 0 &&
            Queue.offerUnsafe(outboundToNode, copy)
          ) {
            return;
          }
          overflowBytes += copy.byteLength;
          if (overflowBytes > NODE_STREAM_MAX_PENDING_BYTES) {
            failInbound(1009, "bridge backpressure overflow");
            return;
          }
          overflow.push(copy);
          ws.pause();
          if (!drainingOverflow) {
            drainingOverflow = true;
            runOverflow(drainOverflow);
          }
        });
        ws.resume();

        // Ordered worker -> node writer fiber; joined on clean close so accepted frames flush
        // to the node before the stream scope closes and sends `*-close`.
        const writerFiber = yield* Effect.gen(function* () {
          for (;;) {
            const next = yield* Queue.take(outboundToNode).pipe(Effect.exit);
            if (Exit.isFailure(next)) return;
            const written = yield* Effect.result(stream.write(next.value));
            if (Result.isFailure(written)) {
              failInbound(1011, "write failed");
              return;
            }
          }
        }).pipe(
          logFailure("InternalNodeBridge: ordered worker->node write pump failed"),
          Effect.forkScoped,
        );

        // Bounded node -> worker reader pump using `boundedSend` (respects highWaterBytes + stallLimit).
        yield* Effect.gen(function* () {
          for (;;) {
            const next = yield* Queue.take(stream.incoming).pipe(Effect.exit);
            if (Exit.isFailure(next)) {
              if (Cause.isDone(Cause.squash(next.cause))) {
                ws.close(1000, "remote closed");
              } else {
                ws.close(1011, "stream failed");
              }
              return;
            }
            if (ws.readyState !== 1) return;
            const sent = yield* Effect.result(sendToWorker(next.value));
            if (Result.isFailure(sent)) {
              return;
            }
          }
        }).pipe(
          logFailure("InternalNodeBridge: bounded node->worker read pump failed"),
          Effect.forkScoped,
        );

        yield* Deferred.await(closedDeferred);
        if (!inboundFailed) {
          yield* Fiber.join(writerFiber).pipe(Effect.timeout(Duration.seconds(10)), Effect.ignore);
        }
        return HttpServerResponse.empty();
      }),
    ).pipe(Effect.catchTag("SocketNeverOpened", () => Effect.succeed(HttpServerResponse.empty())));
  }),
);

const ResourceTunnelsRoute = HttpRouter.add(
  "GET",
  "/internal/nodes/:nodeId/resource-tunnels",
  (request) =>
    Effect.gen(function* () {
      if (!(yield* requireInternalPrincipal)) return unauthorized();
      const params = yield* HttpRouter.params;
      const nodeId = params["nodeId"] ?? "";
      if (nodeId.length === 0) {
        return HttpServerResponse.jsonUnsafe(
          { error: "BadRequestError", message: "Missing nodeId." },
          { status: 400 },
        );
      }
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      const head = upgradeHeadOf(incoming);
      if (head === undefined) {
        return HttpServerResponse.text(
          "Open this internal resource tunnel bridge as a WebSocket.",
          {
            status: 426,
            headers: { upgrade: "websocket" },
          },
        );
      }

      const hub = yield* NodeWssHub;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const ws = yield* acceptWebSocket(bridgeSockets, incoming, head);
          const closedDeferred = yield* Deferred.make<void>();
          const firstMessage = yield* Deferred.make<string, "closed">();

          const onInitialMessage = (data: unknown, isBinary: boolean) => {
            ws.pause();
            if (isBinary) {
              Deferred.doneUnsafe(firstMessage, Exit.fail("closed" as const));
              return;
            }
            const text = Buffer.isBuffer(data)
              ? data.toString("utf8")
              : typeof data === "string"
                ? data
                : "";
            Deferred.doneUnsafe(firstMessage, Exit.succeed(text));
          };
          const onClose = () => {
            Deferred.doneUnsafe(firstMessage, Exit.fail("closed" as const));
            Deferred.doneUnsafe(closedDeferred, Exit.void);
          };
          ws.once("message", onInitialMessage);
          ws.once("close", onClose);
          ws.on("error", onClose);
          ws.resume();

          const initialText = yield* Deferred.await(firstMessage).pipe(
            Effect.timeoutOrElse({
              duration: Duration.seconds(10),
              orElse: () => Effect.fail("closed" as const),
            }),
            Effect.result,
          );
          if (Result.isFailure(initialText)) {
            ws.close(1002, "missing open frame");
            return HttpServerResponse.empty();
          }
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(initialText.success);
          } catch {
            ws.send(JSON.stringify({ ok: false, code: "bad_request", message: "Invalid JSON." }));
            ws.close(1002, "invalid json");
            return HttpServerResponse.empty();
          }
          const openReq = decodeResourceTunnelOpen(parsedJson);
          if (Option.isNone(openReq)) {
            ws.send(
              JSON.stringify({
                ok: false,
                code: "bad_request",
                message: "Invalid resource tunnel open payload.",
              }),
            );
            ws.close(1002, "invalid open");
            return HttpServerResponse.empty();
          }

          const opened = yield* Effect.result(
            hub.openResourceTunnel({
              nodeId,
              ownerUserId: openReq.value.ownerUserId,
              ...(openReq.value.organizationId == null
                ? {}
                : { organizationId: openReq.value.organizationId }),
              ...(openReq.value.streamId === undefined ? {} : { streamId: openReq.value.streamId }),
            }),
          );
          if (Result.isFailure(opened)) {
            const err = opened.failure;
            const code =
              err instanceof NodeOwnershipError
                ? "ownership"
                : err instanceof NodeOfflineError
                  ? "offline"
                  : "stream_closed";
            const message = err instanceof NodeStreamClosedError ? err.reason : err.message;
            ws.send(JSON.stringify({ ok: false, code, message }));
            ws.close(1008, code);
            return HttpServerResponse.empty();
          }

          const channel = opened.success;
          const liveness = yield* WebSocketLiveness;
          yield* keepAlive(ws, liveness.pingEvery);
          ws.send(JSON.stringify({ ok: true, streamId: channel.streamId }));

          // Bounded dropping queue for worker -> node datagrams (UDP semantics: drop excess
          // datagrams rather than stalling control frames or growing memory).
          const outboundToNode = yield* Effect.acquireRelease(
            Queue.dropping<Uint8Array, Cause.Done>(NODE_RESOURCE_TUNNEL_QUEUE_CAPACITY),
            (queue) => Queue.shutdown(queue),
          );
          ws.once("close", () => {
            Queue.endUnsafe(outboundToNode);
          });
          ws.on("error", () => {
            Queue.endUnsafe(outboundToNode);
          });
          ws.on("message", (data, isBinary) => {
            if (!isBinary) return;
            const bytes = Buffer.isBuffer(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : new Uint8Array(0);
            if (bytes.byteLength === 0 || bytes.byteLength > RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES) {
              return;
            }
            Queue.offerUnsafe(outboundToNode, new Uint8Array(bytes));
          });
          ws.resume();

          // Worker -> Node datagram pump.
          yield* Effect.gen(function* () {
            for (;;) {
              const next = yield* Queue.take(outboundToNode).pipe(Effect.exit);
              if (Exit.isFailure(next)) return;
              const sent = yield* Effect.result(channel.send(next.value));
              if (Result.isFailure(sent)) return;
            }
          }).pipe(
            logFailure("InternalNodeBridge: worker->node resource datagram pump failed"),
            Effect.forkScoped,
          );

          // Node -> Worker datagram pump (drops excess when bridge WS send buffer is full).
          yield* Effect.gen(function* () {
            for (;;) {
              const next = yield* Queue.take(channel.incoming).pipe(Effect.exit);
              if (Exit.isFailure(next)) return;
              if (ws.readyState !== 1) return;
              if (ws.bufferedAmount >= liveness.highWaterBytes) continue;
              ws.send(next.value, { binary: true });
            }
          }).pipe(
            logFailure("InternalNodeBridge: node->worker resource datagram pump failed"),
            Effect.forkScoped,
          );

          // Propagate exact node close reason (4001 revoked / 1012 replaced / 1001 disconnected)
          // to the worker bridge client immediately.
          yield* Deferred.await(channel.closed).pipe(
            Effect.tap((reason) =>
              Effect.sync(() => {
                if (ws.readyState === 1 || ws.readyState === 0) {
                  const code =
                    reason === "revoked"
                      ? NODE_WS_CLOSE_REVOKED
                      : reason === "replaced"
                        ? NODE_WS_CLOSE_REPLACED
                        : reason === "released"
                          ? 1000
                          : 1001;
                  ws.close(code, reason);
                }
                Deferred.doneUnsafe(closedDeferred, Exit.void);
              }),
            ),
            logFailure("InternalNodeBridge: resource tunnel close propagator failed"),
            Effect.forkScoped,
          );

          yield* Deferred.await(closedDeferred);
          return HttpServerResponse.empty();
        }),
      ).pipe(
        Effect.catchTag("SocketNeverOpened", () => Effect.succeed(HttpServerResponse.empty())),
      );
    }),
);

const ResourceTunnelReserveRoute = HttpRouter.add(
  "POST",
  "/internal/nodes/:nodeId/resource-tunnels/reserve",
  (request) =>
    Effect.gen(function* () {
      if (!(yield* requireInternalPrincipal)) return unauthorized();
      const params = yield* HttpRouter.params;
      const nodeId = params["nodeId"] ?? "";
      if (nodeId.length === 0) {
        return HttpServerResponse.jsonUnsafe(
          { error: "BadRequestError", message: "Missing nodeId." },
          { status: 400 },
        );
      }
      const boundedBody = yield* readBoundedJsonBody(request, 16 * 1024);
      if (!boundedBody.ok) {
        return HttpServerResponse.jsonUnsafe(
          { error: "BadRequestError", message: "Request body must be valid JSON." },
          { status: 400 },
        );
      }
      const decoded = decodeResourceTunnelReserve(boundedBody.value);
      if (Option.isNone(decoded)) {
        return HttpServerResponse.jsonUnsafe(
          { error: "BadRequestError", message: "Invalid resource tunnel reserve payload." },
          { status: 400 },
        );
      }
      const hub = yield* NodeWssHub;
      const reserved = yield* Effect.result(
        hub.reserveResourceTunnelStreamId({
          nodeId,
          ownerUserId: decoded.value.ownerUserId,
          ...(decoded.value.organizationId == null
            ? {}
            : { organizationId: decoded.value.organizationId }),
        }),
      );
      if (Result.isFailure(reserved)) {
        const err = reserved.failure;
        if (err instanceof NodeOwnershipError) {
          return HttpServerResponse.jsonUnsafe(
            { code: "ownership", message: err.message },
            { status: 403 },
          );
        }
        return HttpServerResponse.jsonUnsafe(
          { code: "offline", message: err.message },
          { status: 503 },
        );
      }
      return HttpServerResponse.jsonUnsafe({ streamId: reserved.success }, { status: 200 });
    }),
);

export const NodeInternalBridgeRoutes: Layer.Layer<
  never,
  never,
  HttpRouter.HttpRouter | HttpRouter.Request<"Requires", NodeWssHub>
> = Layer.mergeAll(
  ConnectionRoute,
  RpcRoute,
  EventsRoute,
  StreamsRoute,
  ResourceTunnelReserveRoute,
  ResourceTunnelsRoute,
);
