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
  NodeOfflineError,
  NodeOwnershipError,
  NodeRpcError,
  NodeRpcTimeoutError,
  NodeStreamClosedError,
  NodeWssHub,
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
import { acceptWebSocket } from "../web-sockets.js";
import { upgradeHeadOf } from "../workspaces/forward-upgrade.js";

const bridgeSockets = new WebSocketServer({ noServer: true, clientTracking: false });

const rpcBridgeBodySchema = Schema.Struct({
  ownerUserId: Schema.NonEmptyString,
  request: nodeRpcRequestSchema,
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
const decodeRpcBody = Schema.decodeUnknownOption(rpcBridgeBodySchema);

const streamOpenBridgeSchema = Schema.Union([
  Schema.Struct({
    ownerUserId: Schema.NonEmptyString,
    kind: Schema.Literal("control"),
    open: nodeControlOpenSchema,
  }),
  Schema.Struct({
    ownerUserId: Schema.NonEmptyString,
    kind: Schema.Literal("forward"),
    open: nodeForwardOpenSchema,
  }),
]);
const decodeStreamOpen = Schema.decodeUnknownOption(streamOpenBridgeSchema);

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
    const rawBody = yield* Effect.result(request.json);
    if (Result.isFailure(rawBody)) {
      return HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Request body must be valid JSON." },
        { status: 400 },
      );
    }
    const decoded = decodeRpcBody(rawBody.success);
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
        return HttpServerResponse.jsonUnsafe(
          { code: err.code, message: err.message },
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
                  kind: "control",
                  open: openReq.value.open,
                }
              : {
                  nodeId,
                  ownerUserId: openReq.value.ownerUserId,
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
        ws.send(JSON.stringify({ ok: true, streamId: stream.streamId }));

        const fibers = yield* FiberSet.make<void, never>();
        const run = yield* FiberSet.runtime(fibers)().pipe(Effect.updateContext(servicesOf<never>));

        ws.on("message", (data, isBinary) => {
          if (!isBinary) return;
          const bytes = Buffer.isBuffer(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(0);
          run(
            stream.write(bytes).pipe(
              logFailure("InternalNodeBridge: stream write failed"),
              Effect.onError(() => Effect.sync(() => ws.close(1011, "write failed"))),
              Effect.ignoreCause,
            ),
          );
        });
        ws.resume();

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
            ws.send(next.value, { binary: true });
          }
        }).pipe(logFailure("InternalNodeBridge: stream read pump failed"), Effect.forkScoped);

        yield* Deferred.await(closedDeferred);
        return HttpServerResponse.empty();
      }),
    ).pipe(Effect.catchTag("SocketNeverOpened", () => Effect.succeed(HttpServerResponse.empty())));
  }),
);

export const NodeInternalBridgeRoutes: Layer.Layer<
  never,
  never,
  HttpRouter.HttpRouter | HttpRouter.Request<"Requires", NodeWssHub>
> = Layer.mergeAll(ConnectionRoute, RpcRoute, EventsRoute, StreamsRoute);
