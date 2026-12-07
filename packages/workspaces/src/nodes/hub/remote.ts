/**
 * Remote `NodeWssHub` client for `apps/worker`: proxies lifecycle RPCs, connection lookups,
 * runtime-exit event subscriptions (SSE), and multiplexed control/forward streams (WebSocket) to
 * the API process's live `NodeWssHub` over `x-sealant-internal-token`.
 */
import { logFailure, servicesOf } from "@sealant/observability";
import {
  type Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema,
  type Scope,
} from "effect";
import { WebSocket } from "ws";

import { INTERNAL_NODE_BRIDGE_HEADER } from "../images/remote.js";
import {
  NODE_MAX_FRAME_PAYLOAD_BYTES,
  nodeCapabilitiesSchema,
  nodeEventSchema,
} from "../protocol.js";
import {
  DEFAULT_NODE_RPC_TIMEOUT,
  NODE_STREAM_QUEUE_CAPACITY,
  NodeOfflineError,
  NodeOwnershipError,
  NodeRpcError,
  NodeRpcTimeoutError,
  NodeStreamClosedError,
  NodeWssHub,
  type NodeConnectionSnapshot,
  type NodeHubEventEnvelope,
  type NodeMultiplexedStream,
  type NodeWssHubService,
} from "./service.js";

const connectionInfoWireSchema = Schema.Struct({
  connected: Schema.Boolean,
  snapshot: Schema.optionalKey(
    Schema.Struct({
      nodeId: Schema.NonEmptyString,
      ownerUserId: Schema.NonEmptyString,
      organizationId: Schema.NullOr(Schema.NonEmptyString),
      connectedAt: Schema.String,
      lastHeartbeatAt: Schema.String,
      capabilities: Schema.NullOr(nodeCapabilitiesSchema),
    }),
  ),
});
const decodeConnectionInfo = Schema.decodeUnknownOption(connectionInfoWireSchema);

const rpcResponseWireSchema = Schema.Struct({
  result: Schema.Unknown,
});
const decodeRpcResponse = Schema.decodeUnknownOption(rpcResponseWireSchema);

const errorBodyWireSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});
const decodeErrorBody = Schema.decodeUnknownOption(errorBodyWireSchema);

const streamAckWireSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), streamId: Schema.Int }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.String,
    message: Schema.String,
  }),
]);
const decodeStreamAck = Schema.decodeUnknownOption(streamAckWireSchema);

const eventEnvelopeWireSchema = Schema.Struct({
  nodeId: Schema.NonEmptyString,
  ownerUserId: Schema.NonEmptyString,
  event: nodeEventSchema,
});
const decodeEventEnvelope = Schema.decodeUnknownOption(eventEnvelopeWireSchema);

export interface RemoteNodeWssHubOptions {
  readonly baseUrl: string;
  readonly internalToken: Redacted.Redacted;
}

const toWsUrl = (httpBase: string, path: string): string => {
  const url = new URL(path, httpBase.endsWith("/") ? httpBase : `${httpBase}/`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
};

const readJsonSafe = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
};

export const make = (options: RemoteNodeWssHubOptions): Effect.Effect<NodeWssHub["Service"]> =>
  Effect.sync(() => {
    const base = options.baseUrl.replace(/\/+$/, "");
    const authHeaders = (): Record<string, string> => ({
      [INTERNAL_NODE_BRIDGE_HEADER]: Redacted.value(options.internalToken),
    });

    const fetchConnectionSnapshot = (
      nodeId: string,
    ): Effect.Effect<NodeConnectionSnapshot | undefined> =>
      Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(
            `${base}/internal/nodes/${encodeURIComponent(nodeId)}/connection`,
            { method: "GET", headers: authHeaders(), signal },
          );
          if (!response.ok) return undefined;
          const decoded = decodeConnectionInfo(await readJsonSafe(response));
          if (Option.isNone(decoded) || !decoded.value.connected || !decoded.value.snapshot) {
            return undefined;
          }
          const snap = decoded.value.snapshot;
          return {
            nodeId: snap.nodeId,
            ownerUserId: snap.ownerUserId,
            organizationId: snap.organizationId,
            connectedAt: new Date(snap.connectedAt),
            lastHeartbeatAt: new Date(snap.lastHeartbeatAt),
            capabilities: snap.capabilities,
          } satisfies NodeConnectionSnapshot;
        },
        catch: () => undefined,
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(10),
          orElse: () => Effect.succeed(undefined),
        }),
        Effect.catch(() => Effect.succeed(undefined)),
      );

    const service: NodeWssHubService = {
      attachConnection: (input) =>
        Effect.die(
          new Error(`attachConnection(${input.nodeId}) is only supported on the API hub process.`),
        ),

      disconnectNode: () => Effect.succeed(false),

      isConnected: (nodeId) => Effect.map(fetchConnectionSnapshot(nodeId), (s) => s !== undefined),

      connectionInfo: (nodeId) => fetchConnectionSnapshot(nodeId),

      callRpc: (input) =>
        Effect.gen(function* () {
          const timeoutDuration = Duration.fromInputUnsafe(
            input.timeout ?? DEFAULT_NODE_RPC_TIMEOUT,
          );
          const timeoutMs = Duration.toMillis(timeoutDuration);
          const response = yield* Effect.tryPromise({
            try: (signal) =>
              fetch(`${base}/internal/nodes/${encodeURIComponent(input.nodeId)}/rpc`, {
                method: "POST",
                headers: {
                  ...authHeaders(),
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  ownerUserId: input.ownerUserId,
                  request: input.request,
                  timeoutMs,
                }),
                signal,
              }),
            catch: (cause) =>
              new NodeOfflineError({
                nodeId: input.nodeId,
                message:
                  cause instanceof Error
                    ? `Failed to reach internal node hub: ${cause.message}`
                    : "Failed to reach internal node hub.",
              }),
          }).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(timeoutMs + 5000),
              orElse: () =>
                Effect.fail(
                  new NodeRpcTimeoutError({
                    nodeId: input.nodeId,
                    method: input.request.method,
                    message: `RPC '${input.request.method}' timed out waiting on internal node hub.`,
                  }),
                ),
            }),
          );

          const body = yield* Effect.promise(() => readJsonSafe(response));
          if (!response.ok) {
            const parsed = decodeErrorBody(body);
            const code = Option.isSome(parsed) ? parsed.value.code : undefined;
            const message =
              (Option.isSome(parsed) ? parsed.value.message : undefined) ??
              `Internal node hub returned HTTP ${String(response.status)}.`;
            if (response.status === 403 || code === "ownership") {
              return yield* new NodeOwnershipError({ nodeId: input.nodeId, message });
            }
            if (response.status === 503 || code === "offline") {
              return yield* new NodeOfflineError({ nodeId: input.nodeId, message });
            }
            if (response.status === 504 || code === "timeout") {
              return yield* new NodeRpcTimeoutError({
                nodeId: input.nodeId,
                method: input.request.method,
                message,
              });
            }
            return yield* new NodeRpcError({
              nodeId: input.nodeId,
              code: code ?? `http_${String(response.status)}`,
              message,
            });
          }

          const decoded = decodeRpcResponse(body);
          if (Option.isNone(decoded)) {
            return yield* new NodeRpcError({
              nodeId: input.nodeId,
              code: "invalid_response",
              message: "Internal node hub returned a malformed RPC response.",
            });
          }
          return decoded.value.result;
        }),

      openStream: (input) =>
        Effect.gen(function* () {
          const wsUrl = toWsUrl(
            base,
            `/internal/nodes/${encodeURIComponent(input.nodeId)}/streams`,
          );
          const incoming = yield* Queue.bounded<Uint8Array, Cause.Done>(NODE_STREAM_QUEUE_CAPACITY);
          const ackDeferred = yield* Deferred.make<
            number,
            NodeOfflineError | NodeOwnershipError | NodeStreamClosedError
          >();

          const ws = yield* Effect.acquireRelease(
            Effect.sync(
              () =>
                new WebSocket(wsUrl, {
                  headers: authHeaders(),
                }),
            ),
            (socket) =>
              Effect.sync(() => {
                if (
                  socket.readyState === WebSocket.OPEN ||
                  socket.readyState === WebSocket.CONNECTING
                ) {
                  socket.close(1000, "closed");
                }
              }).pipe(Effect.andThen(Queue.end(incoming))),
          );

          let acked = false;
          let streamId = 0;

          ws.once("open", () => {
            ws.send(
              JSON.stringify({
                ownerUserId: input.ownerUserId,
                kind: input.kind,
                open: input.open,
              }),
            );
          });

          ws.on("message", (data, isBinary) => {
            if (!acked) {
              acked = true;
              const text = Buffer.isBuffer(data)
                ? data.toString("utf8")
                : typeof data === "string"
                  ? data
                  : "";
              let parsedJson: unknown;
              try {
                parsedJson = JSON.parse(text);
              } catch {
                Deferred.doneUnsafe(
                  ackDeferred,
                  Exit.fail(
                    new NodeStreamClosedError({
                      nodeId: input.nodeId,
                      streamId: 0,
                      reason: "Malformed stream ack from internal node hub.",
                    }),
                  ),
                );
                ws.close(1002, "bad ack");
                return;
              }
              const ack = decodeStreamAck(parsedJson);
              if (Option.isNone(ack)) {
                Deferred.doneUnsafe(
                  ackDeferred,
                  Exit.fail(
                    new NodeStreamClosedError({
                      nodeId: input.nodeId,
                      streamId: 0,
                      reason: "Malformed stream ack from internal node hub.",
                    }),
                  ),
                );
                ws.close(1002, "bad ack");
                return;
              }
              if (!ack.value.ok) {
                const { code, message } = ack.value;
                const err =
                  code === "ownership"
                    ? new NodeOwnershipError({ nodeId: input.nodeId, message })
                    : code === "offline"
                      ? new NodeOfflineError({ nodeId: input.nodeId, message })
                      : new NodeStreamClosedError({
                          nodeId: input.nodeId,
                          streamId: 0,
                          reason: message,
                        });
                Deferred.doneUnsafe(ackDeferred, Exit.fail(err));
                ws.close(1008, code);
                return;
              }
              streamId = ack.value.streamId;
              Deferred.doneUnsafe(ackDeferred, Exit.succeed(streamId));
              return;
            }
            if (!isBinary) return;
            const bytes = Buffer.isBuffer(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : new Uint8Array(0);
            Queue.offerUnsafe(incoming, new Uint8Array(bytes));
          });

          ws.once("error", (error) => {
            if (!acked) {
              acked = true;
              Deferred.doneUnsafe(
                ackDeferred,
                Exit.fail(
                  new NodeOfflineError({
                    nodeId: input.nodeId,
                    message: `Internal node stream bridge failed: ${error.message}`,
                  }),
                ),
              );
            }
            Queue.endUnsafe(incoming);
          });

          ws.once("close", (_code, reason) => {
            if (!acked) {
              acked = true;
              Deferred.doneUnsafe(
                ackDeferred,
                Exit.fail(
                  new NodeOfflineError({
                    nodeId: input.nodeId,
                    message: `Internal node stream bridge closed before ack: ${reason.toString("utf8")}`,
                  }),
                ),
              );
            }
            Queue.endUnsafe(incoming);
          });

          const resolvedStreamId = yield* Deferred.await(ackDeferred).pipe(
            Effect.timeoutOrElse({
              duration: Duration.seconds(15),
              orElse: () =>
                Effect.fail(
                  new NodeOfflineError({
                    nodeId: input.nodeId,
                    message: "Timed out opening internal node stream bridge.",
                  }),
                ),
            }),
          );

          const write = (chunk: Uint8Array): Effect.Effect<void, NodeStreamClosedError> =>
            Effect.gen(function* () {
              if (ws.readyState !== WebSocket.OPEN) {
                return yield* new NodeStreamClosedError({
                  nodeId: input.nodeId,
                  streamId: resolvedStreamId,
                  reason: "Internal node stream bridge is closed.",
                });
              }
              for (
                let offset = 0;
                offset < chunk.byteLength;
                offset += NODE_MAX_FRAME_PAYLOAD_BYTES
              ) {
                const slice = chunk.subarray(
                  offset,
                  Math.min(chunk.byteLength, offset + NODE_MAX_FRAME_PAYLOAD_BYTES),
                );
                yield* Effect.callback<void, NodeStreamClosedError>((resume) => {
                  ws.send(slice, (err) => {
                    if (err) {
                      resume(
                        Effect.fail(
                          new NodeStreamClosedError({
                            nodeId: input.nodeId,
                            streamId: resolvedStreamId,
                            reason: err.message,
                          }),
                        ),
                      );
                    } else {
                      resume(Effect.void);
                    }
                  });
                });
              }
            });

          const close = (): Effect.Effect<void> =>
            Effect.sync(() => {
              if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close(1000, "closed");
              }
            }).pipe(Effect.andThen(Queue.end(incoming)));

          return {
            nodeId: input.nodeId,
            streamId: resolvedStreamId,
            kind: input.kind,
            incoming,
            write,
            close,
          } satisfies NodeMultiplexedStream;
        }),

      sendResourceDatagram: (input) =>
        Effect.fail(
          new NodeOfflineError({
            nodeId: input.nodeId,
            message: "sendResourceDatagram is not supported over remote worker hub bridge.",
          }),
        ),

      subscribeEvents: (handler): Effect.Effect<void, never, Scope.Scope> =>
        Effect.gen(function* () {
          const controller = yield* Effect.acquireRelease(
            Effect.sync(() => new AbortController()),
            (abort) => Effect.sync(() => abort.abort()),
          );

          const pumpOnce = Effect.gen(function* () {
            const response = yield* Effect.tryPromise({
              try: () =>
                fetch(`${base}/internal/nodes/events`, {
                  method: "GET",
                  headers: {
                    ...authHeaders(),
                    accept: "text/event-stream",
                  },
                  signal: controller.signal,
                }),
              catch: (cause) => cause,
            });
            if (!response.ok || response.body === null) {
              return;
            }
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            try {
              for (;;) {
                const step = yield* Effect.tryPromise({
                  try: () => reader.read(),
                  catch: (cause) => cause,
                });
                if (step.done) break;
                buffer += decoder.decode(step.value, { stream: true });
                let boundary = buffer.indexOf("\n\n");
                while (boundary !== -1) {
                  const frame = buffer.slice(0, boundary);
                  buffer = buffer.slice(boundary + 2);
                  boundary = buffer.indexOf("\n\n");
                  const dataLines = frame
                    .split("\n")
                    .filter((line) => line.startsWith("data:"))
                    .map((line) => line.slice(5).trim());
                  if (dataLines.length === 0) continue;
                  let parsed: unknown;
                  try {
                    parsed = JSON.parse(dataLines.join("\n"));
                  } catch {
                    continue;
                  }
                  const envelope = decodeEventEnvelope(parsed);
                  if (Option.isSome(envelope)) {
                    yield* handler(envelope.value satisfies NodeHubEventEnvelope).pipe(
                      Effect.ignore,
                    );
                  }
                }
              }
            } finally {
              void reader.cancel().catch(() => {});
            }
          }).pipe(Effect.ignore);

          const loop = Effect.gen(function* () {
            while (!controller.signal.aborted) {
              yield* pumpOnce;
              if (controller.signal.aborted) break;
              yield* Effect.sleep(Duration.seconds(1));
            }
          }).pipe(
            Effect.updateContext(servicesOf<never>),
            logFailure("RemoteNodeWssHub: SSE event bridge loop failed"),
            Effect.ignoreCause,
          );

          yield* Effect.forkScoped(loop);
        }),

      subscribeResourceDatagrams: () => Effect.void,
    };

    return NodeWssHub.of(service);
  });

export const layer = (options: RemoteNodeWssHubOptions): Layer.Layer<NodeWssHub> =>
  Layer.effect(NodeWssHub, make(options));
