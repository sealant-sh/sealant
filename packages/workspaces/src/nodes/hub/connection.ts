import type { ComputeNodeScope } from "@sealant/db";
import { logFailure } from "@sealant/observability";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberSet,
  Option,
  Queue,
  Result,
  Schedule,
  Schema,
} from "effect";

import {
  decodeJsonPayload,
  encodeNodeFrame,
  nodeResourceTunnelConfigureAckSchema,
  nodeResourceTunnelTeardownAckSchema,
  nodeRpcResponseSchema,
  type NodeCapabilities,
  type NodeFrame,
  type NodeRpcRequest,
} from "../protocol.js";
import {
  NodeOfflineError,
  NodeRpcError,
  NodeStreamClosedError,
  type NodeHubIngressSettings,
  type NodeHubLivenessSettings,
  type NodeResourceTunnelCloseReason,
  type NodeSocket,
} from "./service.js";

const decodeRpcResponse = Schema.decodeUnknownOption(nodeRpcResponseSchema);
const decodeConfigureTunnelAck = Schema.decodeUnknownOption(nodeResourceTunnelConfigureAckSchema);
const decodeTeardownTunnelAck = Schema.decodeUnknownOption(nodeResourceTunnelTeardownAckSchema);

const isSensitiveTunnelRpcMethod = (method: NodeRpcRequest["method"]): boolean =>
  method === "resource-tunnel.configure" || method === "resource-tunnel.teardown";

export interface PendingRpcExpectation {
  readonly runId: string;
  readonly streamId: number;
  readonly keyGeneration?: number;
}

export interface PendingRpcEntry {
  readonly method: NodeRpcRequest["method"];
  readonly expectedTunnelAck?: PendingRpcExpectation;
  readonly deferred: Deferred.Deferred<unknown, NodeOfflineError | Error>;
}

/** `ws.WebSocket.OPEN` numeric constant without forcing a runtime import of `ws`. */
export const WS_READY_STATE_OPEN = 1;
export const WS_READY_STATE_CLOSED = 3;

const CLOSE_GRACE = Duration.millis(1_500);
const DRAIN_POLL = Duration.millis(20);

export interface LiveStreamEntry {
  readonly streamId: number;
  readonly kind: "control" | "forward";
  readonly incoming: Queue.Queue<Uint8Array, Cause.Done>;
  readonly wakeup: Queue.Queue<void>;
  readonly buffer: Array<Uint8Array>;
  bufferBytes: number;
  offeringBytes: number;
  inSlotBytes: number;
  peerClosed: boolean;
  closed: boolean;
}

export interface LiveResourceTunnelEntry {
  readonly streamId: number;
  readonly incoming: Queue.Queue<Uint8Array, Cause.Done>;
  readonly closed: Deferred.Deferred<NodeResourceTunnelCloseReason>;
  closedFlag: boolean;
}

export interface BoundedFrameQueue {
  readonly strategy: "sliding" | "dropping";
  readonly maxItems: number;
  readonly items: Array<NodeFrame>;
  bytes: number;
  readonly wakeup: Queue.Queue<void>;
  closed: boolean;
}

export interface ActiveNodeConnection {
  readonly generation: number;
  readonly connectionId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly scope: ComputeNodeScope;
  readonly organizationId: string | null;
  readonly socket: NodeSocket;
  readonly liveness: NodeHubLivenessSettings;
  readonly ingress: NodeHubIngressSettings;
  readonly connectedAt: Date;
  readonly frameFibers: FiberSet.FiberSet<void, never>;
  lastHeartbeatAt: Date;
  capabilities: NodeCapabilities | null;
  nextStreamId: number;
  pendingIngressBytes: number;
  readonly pendingRpcs: Map<number, PendingRpcEntry>;
  readonly streams: Map<number, LiveStreamEntry>;
  readonly resourceTunnels: Map<number, LiveResourceTunnelEntry>;
  admitted: boolean;
  closed: boolean;
  replaced: boolean;
  revoked: boolean;
}

/** Normalizes any `ws` message buffer representation to a `Uint8Array`. */
export const toUint8Array = (data: unknown): Uint8Array | undefined => {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data) && data.every((part) => part instanceof Uint8Array)) {
    let total = 0;
    for (const part of data) total += part.byteLength;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of data) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return out;
  }
  return undefined;
};

/**
 * Reclaims `inSlotBytes` when the consumer has taken the chunk from the 1-slot queue, and
 * removes a peer-closed stream entry once its final buffered chunk has actually been consumed.
 */
export const reconcileDrainedSlot = (conn: ActiveNodeConnection, entry: LiveStreamEntry): void => {
  if (entry.inSlotBytes > 0 && Queue.sizeUnsafe(entry.incoming) === 0) {
    conn.pendingIngressBytes = Math.max(0, conn.pendingIngressBytes - entry.inSlotBytes);
    entry.inSlotBytes = 0;
  }
  if (
    entry.peerClosed &&
    entry.inSlotBytes === 0 &&
    entry.offeringBytes === 0 &&
    entry.buffer.length === 0
  ) {
    conn.streams.delete(entry.streamId);
  }
};

const reconcileAllDrainedSlots = (conn: ActiveNodeConnection): void => {
  for (const entry of Array.from(conn.streams.values())) {
    reconcileDrainedSlot(conn, entry);
  }
};

/** Releases all buffered bytes accounted to `entry` back to the connection ingress budget. */
export const releaseStreamEntryBytes = (
  conn: ActiveNodeConnection,
  entry: LiveStreamEntry,
): void => {
  const held = entry.inSlotBytes + entry.offeringBytes + entry.bufferBytes;
  conn.pendingIngressBytes = Math.max(0, conn.pendingIngressBytes - held);
  entry.inSlotBytes = 0;
  entry.offeringBytes = 0;
  entry.bufferBytes = 0;
  entry.buffer.length = 0;
};

/** Creates a connection-budgeted inbound frame queue (`sliding` for events, `dropping` for datagrams). */
export const makeBoundedFrameQueue = (
  strategy: "sliding" | "dropping",
  maxItems: number,
): Effect.Effect<BoundedFrameQueue> =>
  Effect.map(Queue.dropping<void>(1), (wakeup) => ({
    strategy,
    maxItems,
    items: [],
    bytes: 0,
    wakeup,
    closed: false,
  }));

/** Enqueues an inbound event/datagram frame while charging its payload bytes to `conn.pendingIngressBytes`. */
export const enqueueBoundedFrame = (
  conn: ActiveNodeConnection,
  queue: BoundedFrameQueue,
  frame: NodeFrame,
): boolean => {
  if (queue.closed || conn.closed) return false;
  const size = frame.payload.byteLength;
  if (conn.pendingIngressBytes + size > conn.ingress.maxConnectionPendingBytes) {
    reconcileAllDrainedSlots(conn);
  }
  if (queue.strategy === "sliding") {
    while (
      (queue.items.length >= queue.maxItems ||
        conn.pendingIngressBytes + size > conn.ingress.maxConnectionPendingBytes) &&
      queue.items.length > 0
    ) {
      const dropped = queue.items.shift();
      if (dropped !== undefined) {
        const droppedBytes = dropped.payload.byteLength;
        queue.bytes = Math.max(0, queue.bytes - droppedBytes);
        conn.pendingIngressBytes = Math.max(0, conn.pendingIngressBytes - droppedBytes);
      }
    }
    if (conn.pendingIngressBytes + size > conn.ingress.maxConnectionPendingBytes) {
      return false;
    }
  } else if (
    queue.items.length >= queue.maxItems ||
    conn.pendingIngressBytes + size > conn.ingress.maxConnectionPendingBytes
  ) {
    return false;
  }

  queue.items.push({
    kind: frame.kind,
    streamId: frame.streamId,
    payload: new Uint8Array(frame.payload),
  });
  queue.bytes += size;
  conn.pendingIngressBytes += size;
  Queue.offerUnsafe(queue.wakeup, undefined);
  return true;
};

/** Drains a {@link BoundedFrameQueue} in FIFO order, releasing each frame's byte charge on take. */
export const drainBoundedFrameQueue = (
  conn: ActiveNodeConnection,
  queue: BoundedFrameQueue,
  handle: (frame: NodeFrame) => Effect.Effect<void>,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    while (!queue.closed && !conn.closed) {
      const next = queue.items.shift();
      if (next !== undefined) {
        const size = next.payload.byteLength;
        queue.bytes = Math.max(0, queue.bytes - size);
        conn.pendingIngressBytes = Math.max(0, conn.pendingIngressBytes - size);
        yield* handle(next);
        continue;
      }
      const woken = yield* Queue.take(queue.wakeup).pipe(Effect.result);
      if (Result.isFailure(woken)) return;
    }
  });

/** Shuts down a {@link BoundedFrameQueue} and releases all retained bytes back to the connection. */
export const shutdownBoundedFrameQueue = (
  conn: ActiveNodeConnection,
  queue: BoundedFrameQueue,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    queue.closed = true;
    conn.pendingIngressBytes = Math.max(0, conn.pendingIngressBytes - queue.bytes);
    queue.bytes = 0;
    queue.items.length = 0;
    yield* Queue.shutdown(queue.wakeup).pipe(Effect.ignore);
  });

/**
 * Enqueues an inbound stream data chunk synchronously with strict per-stream and per-connection
 * pending byte accounting. Returns `false` if the stream exceeded its ingress budget (caller must
 * close and drop the slow stream).
 */
export const enqueueStreamIngressChunk = (
  conn: ActiveNodeConnection,
  entry: LiveStreamEntry,
  payload: Uint8Array,
): boolean => {
  if (entry.closed || entry.peerClosed) return true;
  reconcileDrainedSlot(conn, entry);
  const size = payload.byteLength;
  const streamPending = entry.inSlotBytes + entry.offeringBytes + entry.bufferBytes;
  if (
    streamPending + size > conn.ingress.maxStreamPendingBytes ||
    entry.buffer.length >= conn.ingress.maxStreamQueueCapacity
  ) {
    return false;
  }
  if (conn.pendingIngressBytes + size > conn.ingress.maxConnectionPendingBytes) {
    reconcileAllDrainedSlots(conn);
    if (conn.pendingIngressBytes + size > conn.ingress.maxConnectionPendingBytes) {
      return false;
    }
  }
  // Copy slice so the underlying `ws` buffer can be reused safely.
  entry.buffer.push(new Uint8Array(payload));
  entry.bufferBytes += size;
  conn.pendingIngressBytes += size;
  Queue.offerUnsafe(entry.wakeup, undefined);
  return true;
};

/**
 * Single connection-scoped pump per open stream: hands buffered chunks in FIFO order to the
 * 1-slot `entry.incoming` queue, keeping byte accounting exact and exiting cleanly on shutdown.
 */
export const pumpStreamIngress = (
  conn: ActiveNodeConnection,
  entry: LiveStreamEntry,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    while (!entry.closed && !conn.closed) {
      const nextChunk = entry.buffer.shift();
      if (nextChunk !== undefined) {
        entry.bufferBytes = Math.max(0, entry.bufferBytes - nextChunk.byteLength);
        entry.offeringBytes = nextChunk.byteLength;
        const offered = yield* Queue.offer(entry.incoming, nextChunk);
        if (!offered || entry.closed || conn.closed) {
          break;
        }
        // Offering into the 1-slot queue succeeded, so any previously slotted chunk was taken.
        conn.pendingIngressBytes = Math.max(0, conn.pendingIngressBytes - entry.inSlotBytes);
        entry.inSlotBytes = nextChunk.byteLength;
        entry.offeringBytes = 0;
        continue;
      }

      if (entry.peerClosed) {
        yield* Queue.end(entry.incoming).pipe(Effect.ignore);
        yield* Queue.shutdown(entry.wakeup).pipe(Effect.ignore);
        // Keep `inSlotBytes` charged until the consumer actually takes the final chunk (or the
        // stream/connection discards it via `Queue.shutdown`).
        reconcileDrainedSlot(conn, entry);
        return;
      }

      const woken = yield* Queue.take(entry.wakeup).pipe(Effect.result);
      if (Result.isFailure(woken)) return;
    }
  });

/** Closes a socket gracefully within `CLOSE_GRACE`, terminating if the peer does not answer. */
export const closeSocketGracefully = (
  socket: NodeSocket,
  code: number,
  reason: string,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (socket.readyState === WS_READY_STATE_CLOSED) return Effect.void;
    const waitClose = Effect.callback<void>((resume) => {
      if (socket.readyState === WS_READY_STATE_CLOSED) {
        resume(Effect.void);
        return;
      }
      const onClose = () => resume(Effect.void);
      socket.on("close", onClose);
      return Effect.sync(() => socket.off("close", onClose));
    });
    if (socket.readyState === WS_READY_STATE_OPEN) {
      socket.close(code, reason);
    }
    return waitClose.pipe(
      Effect.timeoutOrElse({
        duration: CLOSE_GRACE,
        orElse: () => Effect.sync(() => socket.terminate()),
      }),
    );
  });

const dispatchWsSend = (
  conn: ActiveNodeConnection,
  streamId: number,
  encoded: Uint8Array,
  remainingMs: number,
): Effect.Effect<void, NodeStreamClosedError> => {
  const { socket, nodeId } = conn;
  return Effect.callback<void, NodeStreamClosedError>((resume) => {
    let settled = false;
    const finish = (effect: Effect.Effect<void, NodeStreamClosedError>) => {
      if (settled) return;
      settled = true;
      socket.off("close", onClose);
      resume(effect);
    };
    const onClose = () => {
      finish(
        Effect.fail(
          new NodeStreamClosedError({
            nodeId,
            streamId,
            reason: "node socket closed while sending frame",
          }),
        ),
      );
    };
    if (conn.closed || socket.readyState !== WS_READY_STATE_OPEN) {
      finish(
        Effect.fail(
          new NodeStreamClosedError({
            nodeId,
            streamId,
            reason: "node socket closed before send",
          }),
        ),
      );
      return;
    }
    socket.on("close", onClose);
    socket.send(encoded, (error) => {
      if (error !== undefined && error !== null) {
        finish(
          Effect.fail(
            new NodeStreamClosedError({
              nodeId,
              streamId,
              reason: error.message,
            }),
          ),
        );
      } else {
        finish(Effect.void);
      }
    });
    return Effect.sync(() => {
      settled = true;
      socket.off("close", onClose);
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(remainingMs),
      orElse: () => {
        socket.terminate();
        return Effect.fail(
          new NodeStreamClosedError({
            nodeId,
            streamId,
            reason: "node socket send callback stalled past backpressure limit",
          }),
        );
      },
    }),
  );
};

/**
 * Encodes the frame and waits for backpressure on the caller's interruptible fiber (so a cancelled
 * or timed-out caller never transmits an expired frame once the buffer drains), then runs the
 * actual `ws.send` + `stallLimit` watchdog inside `conn.frameFibers` so an already-started send
 * still terminates a wedged socket even if the caller times out.
 */
export const sendBoundedFrame = (
  conn: ActiveNodeConnection,
  frame: NodeFrame,
): Effect.Effect<void, NodeStreamClosedError> =>
  Effect.gen(function* () {
    const { socket, liveness, nodeId } = conn;
    if (conn.closed || socket.readyState !== WS_READY_STATE_OPEN) {
      return yield* new NodeStreamClosedError({
        nodeId,
        streamId: frame.streamId,
        reason: "node socket is not open",
      });
    }

    let encoded: Uint8Array;
    try {
      encoded = encodeNodeFrame(frame);
    } catch (error) {
      return yield* new NodeStreamClosedError({
        nodeId,
        streamId: frame.streamId,
        reason: error instanceof Error ? error.message : "failed to encode node frame",
      });
    }

    const clock = yield* Clock.Clock;
    const stallMs = Math.max(1, Duration.toMillis(liveness.stallLimit));
    const deadline = (yield* clock.currentTimeMillis) + stallMs;

    if (socket.bufferedAmount > liveness.highWaterBytes) {
      while (socket.bufferedAmount > liveness.highWaterBytes) {
        if (conn.closed || socket.readyState !== WS_READY_STATE_OPEN) {
          return yield* new NodeStreamClosedError({
            nodeId,
            streamId: frame.streamId,
            reason: "node socket closed while draining send buffer",
          });
        }
        if ((yield* clock.currentTimeMillis) >= deadline) {
          socket.terminate();
          return yield* new NodeStreamClosedError({
            nodeId,
            streamId: frame.streamId,
            reason: "node socket stalled past backpressure limit",
          });
        }
        yield* Effect.sleep(DRAIN_POLL);
      }
    }

    const remainingMs = deadline - (yield* clock.currentTimeMillis);
    if (remainingMs <= 0) {
      socket.terminate();
      return yield* new NodeStreamClosedError({
        nodeId,
        streamId: frame.streamId,
        reason: "node socket stalled past backpressure limit",
      });
    }

    const done = yield* Deferred.make<void, NodeStreamClosedError>();
    yield* FiberSet.run(
      conn.frameFibers,
      dispatchWsSend(conn, frame.streamId, encoded, remainingMs).pipe(
        Effect.onExit((exit) =>
          Deferred.done(
            done,
            Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
              ? Exit.fail(
                  new NodeStreamClosedError({
                    nodeId,
                    streamId: frame.streamId,
                    reason: "node socket closed while sending frame",
                  }),
                )
              : exit,
          ),
        ),
        logFailure("NodeWssHub: outbound send watchdog failed"),
        Effect.ignore,
      ),
    );
    return yield* Deferred.await(done);
  });

/**
 * Periodic ping/pong liveness loop for a connected node. Terminates a socket that missed its
 * previous pong so sleeping laptops or dropped NAT mappings are detected cleanly.
 */
export const runNodeKeepAlive = (conn: ActiveNodeConnection): Effect.Effect<void> =>
  Effect.scoped(
    Effect.gen(function* () {
      let alive = true;
      const onPong = () => {
        alive = true;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          conn.socket.on("pong", onPong);
        }),
        () =>
          Effect.sync(() => {
            conn.socket.off("pong", onPong);
          }),
      );

      yield* Effect.repeat(
        Effect.sync(() => {
          if (conn.closed || conn.socket.readyState !== WS_READY_STATE_OPEN) return;
          if (!alive) {
            conn.socket.terminate();
            return;
          }
          alive = false;
          conn.socket.ping();
        }),
        Schedule.spaced(conn.liveness.pingEvery),
      );
    }),
  );

/** Resolves a `Deferred` immediately without spawning a fiber. */
export const completeDeferredVoid = (deferred: Deferred.Deferred<void>): void => {
  Deferred.doneUnsafe(deferred, Exit.void);
};

/** Decodes an inbound `rpc-response` frame and resolves its matching pending RPC synchronously. */
export const resolveRpcResponseFrame = (conn: ActiveNodeConnection, frame: NodeFrame): void => {
  const pending = conn.pendingRpcs.get(frame.streamId);
  if (pending === undefined) return;
  conn.pendingRpcs.delete(frame.streamId);
  const sensitive = isSensitiveTunnelRpcMethod(pending.method);
  let parsed: unknown;
  try {
    parsed = decodeJsonPayload(frame.payload);
  } catch {
    Deferred.doneUnsafe(
      pending.deferred,
      Exit.fail(
        new NodeRpcError({
          nodeId: conn.nodeId,
          code: "invalid-response",
          message: "Node returned non-JSON RPC response.",
        }),
      ),
    );
    return;
  }
  const decoded = decodeRpcResponse(parsed);
  if (Option.isNone(decoded)) {
    Deferred.doneUnsafe(
      pending.deferred,
      Exit.fail(
        new NodeRpcError({
          nodeId: conn.nodeId,
          code: "invalid-response",
          message: "Node returned malformed RPC response.",
        }),
      ),
    );
    return;
  }
  const response = decoded.value;
  if (response.ok) {
    if (pending.method === "resource-tunnel.configure") {
      const ack = decodeConfigureTunnelAck(response.result);
      const expected = pending.expectedTunnelAck;
      if (
        Option.isNone(ack) ||
        expected === undefined ||
        expected.keyGeneration === undefined ||
        ack.value.runId !== expected.runId ||
        ack.value.streamId !== expected.streamId ||
        ack.value.keyGeneration !== expected.keyGeneration
      ) {
        Deferred.doneUnsafe(
          pending.deferred,
          Exit.fail(
            new NodeRpcError({
              nodeId: conn.nodeId,
              code: "invalid-ack",
              message:
                "Paired compute node returned an invalid resource tunnel configure acknowledgement.",
            }),
          ),
        );
        return;
      }
      // Strictly return the request's validated identifiers so node-supplied strings never echo.
      Deferred.doneUnsafe(
        pending.deferred,
        Exit.succeed({
          accepted: ack.value.accepted,
          runId: expected.runId,
          streamId: expected.streamId,
          keyGeneration: expected.keyGeneration,
        }),
      );
      return;
    }
    if (pending.method === "resource-tunnel.teardown") {
      const ack = decodeTeardownTunnelAck(response.result);
      const expected = pending.expectedTunnelAck;
      if (
        Option.isNone(ack) ||
        expected === undefined ||
        ack.value.runId !== expected.runId ||
        ack.value.streamId !== expected.streamId
      ) {
        Deferred.doneUnsafe(
          pending.deferred,
          Exit.fail(
            new NodeRpcError({
              nodeId: conn.nodeId,
              code: "invalid-ack",
              message:
                "Paired compute node returned an invalid resource tunnel teardown acknowledgement.",
            }),
          ),
        );
        return;
      }
      Deferred.doneUnsafe(
        pending.deferred,
        Exit.succeed({
          tornDown: ack.value.tornDown,
          runId: expected.runId,
          streamId: expected.streamId,
        }),
      );
      return;
    }
    Deferred.doneUnsafe(pending.deferred, Exit.succeed(response.result));
  } else {
    // Sanitize BOTH `code` and `message` for sensitive tunnel RPCs before the hub span closes so
    // a hostile/buggy node can never reflect `clientPrivateKey` into traces, logs, or HTTP responses.
    Deferred.doneUnsafe(
      pending.deferred,
      Exit.fail(
        new NodeRpcError({
          nodeId: conn.nodeId,
          code: sensitive ? "tunnel-rpc-failed" : response.code,
          message: sensitive
            ? "Paired compute node rejected the resource tunnel RPC."
            : response.message,
        }),
      ),
    );
  }
};
