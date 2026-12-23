/**
 * Remote `NodeWssClient` for `apps/worker`: proxies connection lookups, lifecycle RPCs,
 * multiplexed control/forward streams (WebSocket with lossless ordered backpressure and explicit
 * `maxPayload`), and runtime-exit event subscriptions (SSE) to the API process's live `NodeWssHub`
 * over `x-sealant-internal-token`.
 */
import { computeNodeScopeValues } from "@sealant/db";
import { logFailure, servicesOf } from "@sealant/observability";
import {
  type Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberSet,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema,
  type Scope,
} from "effect";
import { WebSocket } from "ws";

import { RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES } from "../../runtime/resource-tunnel/network-policy.js";
import { INTERNAL_NODE_BRIDGE_HEADER } from "../images/remote.js";
import {
  NODE_MAX_FRAME_PAYLOAD_BYTES,
  nodeCapabilitiesSchema,
  nodeEventSchema,
} from "../protocol.js";
import {
  DEFAULT_NODE_HUB_LIVENESS,
  DEFAULT_NODE_RPC_TIMEOUT,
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
  NodeWssClient,
  type NodeConnectionSnapshot,
  type NodeHubEventEnvelope,
  type NodeMultiplexedStream,
  type NodeResourceTunnelChannel,
  type NodeResourceTunnelCloseReason,
  type NodeWssClientService,
} from "./service.js";

const connectionInfoWireSchema = Schema.Struct({
  connected: Schema.Boolean,
  snapshot: Schema.optionalKey(
    Schema.Struct({
      nodeId: Schema.NonEmptyString,
      ownerUserId: Schema.NonEmptyString,
      scope: Schema.optionalKey(Schema.Literals(computeNodeScopeValues)),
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

const reserveStreamResponseWireSchema = Schema.Struct({
  streamId: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(0x7fff_ffff),
  ),
});
const decodeReserveStreamResponse = Schema.decodeUnknownOption(reserveStreamResponseWireSchema);

const eventEnvelopeWireSchema = Schema.Struct({
  nodeId: Schema.NonEmptyString,
  ownerUserId: Schema.NonEmptyString,
  event: nodeEventSchema,
});
const decodeEventEnvelope = Schema.decodeUnknownOption(eventEnvelopeWireSchema);

export interface RemoteNodeWssClientOptions {
  /** Base URL of the API server serving `/internal/nodes/*` (e.g. `http://api:4000`). */
  readonly baseUrl: string;
  /** Shared secret matching `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN` on the API server. */
  readonly internalToken: Redacted.Redacted;
}

const toWsUrl = (baseUrl: string, path: string): string => {
  const url = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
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

export const make = (
  options: RemoteNodeWssClientOptions,
): Effect.Effect<NodeWssClient["Service"]> =>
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
            { method: "GET", headers: authHeaders(), redirect: "error", signal },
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
            scope: snap.scope ?? "personal",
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

    const service: NodeWssClientService = {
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
                  ...(input.organizationId == null ? {} : { organizationId: input.organizationId }),
                  request: input.request,
                  timeoutMs,
                }),
                redirect: "error",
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
          const inboundFibers = yield* FiberSet.make<void, never>();
          const runInbound = yield* FiberSet.runtime(inboundFibers)().pipe(
            Effect.updateContext(servicesOf<never>),
          );

          const ws = yield* Effect.acquireRelease(
            Effect.sync(
              () =>
                new WebSocket(wsUrl, {
                  headers: authHeaders(),
                  maxPayload: NODE_MAX_FRAME_PAYLOAD_BYTES,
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

          // Lossless ordered backpressure: when the bounded incoming queue is full, pause the
          // bridge socket and drain any frames already decoded from the same TCP chunk in order
          // before resuming. If buffered overflow ever exceeds the byte cap, close fail-closed
          // rather than silently dropping bytes.
          const overflow: Array<Uint8Array> = [];
          let overflowBytes = 0;
          let drainingOverflow = false;
          let inboundFailed = false;
          let peerClosed = false;

          const failInboundBackpressure = (code: number, reason: string) => {
            if (inboundFailed) return;
            inboundFailed = true;
            overflow.length = 0;
            overflowBytes = 0;
            ws.close(code, reason);
            Queue.endUnsafe(incoming);
          };

          const isInboundFailed = () => inboundFailed;
          const drainOverflow = Effect.gen(function* () {
            try {
              while (!isInboundFailed() && overflow.length > 0) {
                const next = overflow.shift();
                if (next === undefined) break;
                overflowBytes = Math.max(0, overflowBytes - next.byteLength);
                yield* Queue.offer(incoming, next);
              }
            } finally {
              drainingOverflow = false;
              if (!isInboundFailed() && overflow.length === 0) {
                if (peerClosed) {
                  Queue.endUnsafe(incoming);
                } else if (ws.readyState === WebSocket.OPEN) {
                  ws.resume();
                }
              }
            }
          }).pipe(
            Effect.onError(() =>
              Effect.sync(() => failInboundBackpressure(1011, "inbound queue closed")),
            ),
            Effect.ignoreCause,
          );

          ws.once("open", () => {
            ws.send(
              JSON.stringify({
                ownerUserId: input.ownerUserId,
                ...(input.organizationId == null ? {} : { organizationId: input.organizationId }),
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
            if (inboundFailed) return;
            if (!isBinary) {
              failInboundBackpressure(1002, "unexpected text frame on binary stream");
              return;
            }
            const bytes = Buffer.isBuffer(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : new Uint8Array(0);
            const copy = new Uint8Array(bytes);
            if (!drainingOverflow && overflow.length === 0 && Queue.offerUnsafe(incoming, copy)) {
              return;
            }
            overflowBytes += copy.byteLength;
            if (overflowBytes > NODE_STREAM_MAX_PENDING_BYTES) {
              failInboundBackpressure(1009, "bridge backpressure overflow");
              return;
            }
            overflow.push(copy);
            ws.pause();
            if (!drainingOverflow) {
              drainingOverflow = true;
              runInbound(drainOverflow);
            }
          });

          let sendWaiters: Array<() => void> = [];
          const wakeSendWaiters = () => {
            const pending = sendWaiters;
            sendWaiters = [];
            for (const wake of pending) wake();
          };

          ws.on("error", (error) => {
            wakeSendWaiters();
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
            wakeSendWaiters();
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
            peerClosed = true;
            if (!drainingOverflow && overflow.length === 0) {
              Queue.endUnsafe(incoming);
            }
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

          const hasSendRoom = () =>
            ws.readyState !== WebSocket.OPEN ||
            ws.bufferedAmount <= DEFAULT_NODE_HUB_LIVENESS.highWaterBytes;

          const waitSendRoom = Effect.callback<void>((resume) => {
            const check = () => (hasSendRoom() ? resume(Effect.void) : sendWaiters.push(check));
            check();
            return Effect.sync(() => {
              sendWaiters = sendWaiters.filter((waiter) => waiter !== check);
            });
          }).pipe(
            Effect.timeoutOrElse({
              duration: DEFAULT_NODE_HUB_LIVENESS.stallLimit,
              orElse: () =>
                Effect.sync(() => ws.terminate()).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new NodeStreamClosedError({
                        nodeId: input.nodeId,
                        streamId: resolvedStreamId,
                        reason: "Internal node stream bridge stalled on outbound backpressure.",
                      }),
                    ),
                  ),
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
                if (!hasSendRoom()) {
                  yield* waitSendRoom;
                }
                if (ws.readyState !== WebSocket.OPEN) {
                  return yield* new NodeStreamClosedError({
                    nodeId: input.nodeId,
                    streamId: resolvedStreamId,
                    reason: "Internal node stream bridge closed while waiting for backpressure.",
                  });
                }
                const slice = chunk.subarray(
                  offset,
                  Math.min(chunk.byteLength, offset + NODE_MAX_FRAME_PAYLOAD_BYTES),
                );
                yield* Effect.callback<void, NodeStreamClosedError>((resume) => {
                  ws.send(slice, { binary: true }, (err) => {
                    wakeSendWaiters();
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

      reserveResourceTunnelStreamId: (input) =>
        Effect.gen(function* () {
          const response = yield* Effect.tryPromise({
            try: (signal) =>
              fetch(
                `${base}/internal/nodes/${encodeURIComponent(input.nodeId)}/resource-tunnels/reserve`,
                {
                  method: "POST",
                  headers: {
                    ...authHeaders(),
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({
                    ownerUserId: input.ownerUserId,
                    ...(input.organizationId == null
                      ? {}
                      : { organizationId: input.organizationId }),
                  }),
                  redirect: "error",
                  signal,
                },
              ),
            catch: (cause) =>
              new NodeOfflineError({
                nodeId: input.nodeId,
                message: `Internal node hub unreachable: ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
          });
          const body = yield* Effect.promise(() => readJsonSafe(response));
          if (!response.ok) {
            const errBody = decodeErrorBody(body);
            const message =
              Option.isSome(errBody) && errBody.value.message !== undefined
                ? errBody.value.message
                : `Internal node bridge returned HTTP ${String(response.status)}.`;
            if (response.status === 403) {
              return yield* new NodeOwnershipError({ nodeId: input.nodeId, message });
            }
            return yield* new NodeOfflineError({ nodeId: input.nodeId, message });
          }
          const decoded = decodeReserveStreamResponse(body);
          if (Option.isNone(decoded)) {
            return yield* new NodeOfflineError({
              nodeId: input.nodeId,
              message: "Malformed streamId reservation response from internal node hub.",
            });
          }
          return decoded.value.streamId;
        }),

      openResourceTunnel: (input) =>
        Effect.gen(function* () {
          const wsUrl = toWsUrl(
            base,
            `/internal/nodes/${encodeURIComponent(input.nodeId)}/resource-tunnels`,
          );
          const incoming = yield* Queue.dropping<Uint8Array, Cause.Done>(
            NODE_RESOURCE_TUNNEL_QUEUE_CAPACITY,
          );
          const ackDeferred = yield* Deferred.make<
            number,
            NodeOfflineError | NodeOwnershipError | NodeStreamClosedError
          >();
          const closed = yield* Deferred.make<NodeResourceTunnelCloseReason>();

          const ws = yield* Effect.acquireRelease(
            Effect.sync(
              () =>
                new WebSocket(wsUrl, {
                  headers: authHeaders(),
                  perMessageDeflate: false,
                  maxPayload: RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES,
                }),
            ),
            (socket) =>
              Effect.sync(() => {
                Deferred.doneUnsafe(closed, Exit.succeed("released" as const));
                if (
                  socket.readyState === WebSocket.OPEN ||
                  socket.readyState === WebSocket.CONNECTING
                ) {
                  socket.close(1000, "released");
                }
              }).pipe(Effect.andThen(Queue.end(incoming))),
          );

          let acked = false;
          let streamId = 0;

          ws.once("open", () => {
            ws.send(
              JSON.stringify({
                ownerUserId: input.ownerUserId,
                ...(input.organizationId == null ? {} : { organizationId: input.organizationId }),
                ...(input.streamId === undefined ? {} : { streamId: input.streamId }),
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
                      reason: "Malformed resource tunnel ack from internal node hub.",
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
                      reason: "Malformed resource tunnel ack from internal node hub.",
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
            if (bytes.byteLength === 0 || bytes.byteLength > RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES) {
              return;
            }
            Queue.offerUnsafe(incoming, new Uint8Array(bytes));
          });

          ws.on("error", (error) => {
            if (!acked) {
              acked = true;
              Deferred.doneUnsafe(
                ackDeferred,
                Exit.fail(
                  new NodeOfflineError({
                    nodeId: input.nodeId,
                    message: `Internal resource tunnel bridge failed: ${error.message}`,
                  }),
                ),
              );
            }
            Deferred.doneUnsafe(closed, Exit.succeed("disconnected" as const));
            Queue.endUnsafe(incoming);
          });

          ws.once("close", (code, reason) => {
            if (!acked) {
              acked = true;
              Deferred.doneUnsafe(
                ackDeferred,
                Exit.fail(
                  new NodeOfflineError({
                    nodeId: input.nodeId,
                    message: `Internal resource tunnel bridge closed before ack: ${reason.toString("utf8")}`,
                  }),
                ),
              );
            }
            const closeReason: NodeResourceTunnelCloseReason =
              code === NODE_WS_CLOSE_REVOKED
                ? "revoked"
                : code === NODE_WS_CLOSE_REPLACED
                  ? "replaced"
                  : code === 1000
                    ? "released"
                    : "disconnected";
            Deferred.doneUnsafe(closed, Exit.succeed(closeReason));
            Queue.endUnsafe(incoming);
          });

          const resolvedStreamId = yield* Deferred.await(ackDeferred).pipe(
            Effect.timeoutOrElse({
              duration: Duration.seconds(15),
              orElse: () =>
                Effect.fail(
                  new NodeOfflineError({
                    nodeId: input.nodeId,
                    message: "Timed out opening internal resource tunnel bridge.",
                  }),
                ),
            }),
          );

          const send = (
            datagram: Uint8Array,
          ): Effect.Effect<void, NodeOfflineError | NodeOwnershipError | NodeStreamClosedError> =>
            Effect.suspend(() => {
              if (ws.readyState !== WebSocket.OPEN) {
                return Effect.fail(
                  new NodeStreamClosedError({
                    nodeId: input.nodeId,
                    streamId: resolvedStreamId,
                    reason: "Internal resource tunnel bridge is closed.",
                  }),
                );
              }
              if (datagram.byteLength === 0) return Effect.void;
              if (datagram.byteLength > RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES) {
                return Effect.fail(
                  new NodeStreamClosedError({
                    nodeId: input.nodeId,
                    streamId: resolvedStreamId,
                    reason: `Resource tunnel datagram (${String(datagram.byteLength)} bytes) exceeds ${String(RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES)} bytes.`,
                  }),
                );
              }
              if (ws.bufferedAmount >= DEFAULT_NODE_HUB_LIVENESS.highWaterBytes) {
                return Effect.void;
              }
              return Effect.callback<void, NodeStreamClosedError>((resume) => {
                ws.send(datagram, { binary: true }, (err) => {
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
            });

          const close = (): Effect.Effect<void> =>
            Effect.sync(() => {
              Deferred.doneUnsafe(closed, Exit.succeed("released" as const));
              if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close(1000, "released");
              }
            }).pipe(Effect.andThen(Queue.end(incoming)));

          return {
            nodeId: input.nodeId,
            ownerUserId: input.ownerUserId,
            streamId: resolvedStreamId,
            incoming,
            send,
            closed,
            close,
          } satisfies NodeResourceTunnelChannel;
        }),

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
                  redirect: "error",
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
            logFailure("RemoteNodeWssClient: SSE event bridge loop failed"),
            Effect.ignoreCause,
          );

          yield* Effect.forkScoped(loop);
        }),
    };

    return NodeWssClient.of(service);
  });

export const layer = (options: RemoteNodeWssClientOptions): Layer.Layer<NodeWssClient> =>
  Layer.effect(NodeWssClient, make(options));
