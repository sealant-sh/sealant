import type { ComputeNodesRepoService } from "@sealant/db";
import { logFailure } from "@sealant/observability";
import {
  type Cause,
  Deferred,
  Effect,
  Exit,
  FiberSet,
  Option,
  Queue,
  Schema,
  type Scope,
  Semaphore,
} from "effect";
import type { Duration } from "effect";

import { RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES } from "../../runtime/resource-tunnel/network-policy.js";
import {
  decodeJsonPayload,
  decodeNodeFrame,
  encodeJsonPayload,
  nodeEventSchema,
  type NodeFrame,
  type NodeRpcRequest,
} from "../protocol.js";
import {
  enqueueBoundedFrame,
  enqueueStreamIngressChunk,
  pumpStreamIngress,
  releaseStreamEntryBytes,
  resolveRpcResponseFrame,
  sendBoundedFrame,
  toUint8Array,
  WS_READY_STATE_OPEN,
  type ActiveNodeConnection,
  type BoundedFrameQueue,
  type LiveStreamEntry,
} from "./connection.js";
import {
  DEFAULT_NODE_RPC_TIMEOUT,
  NODE_RESOURCE_TUNNEL_QUEUE_CAPACITY,
  NODE_WS_CLOSE_PROTOCOL_ERROR,
  NodeOfflineError,
  NodeRpcError,
  NodeRpcTimeoutError,
  NodeStreamClosedError,
  type NodeHubEventEnvelope,
  type NodeMultiplexedStream,
  type NodeResourceDatagramEnvelope,
  type NodeResourceTunnelChannel,
  type NodeResourceTunnelCloseReason,
  type OpenNodeResourceTunnelInput,
  type OpenNodeStreamInput,
} from "./service.js";

const decodeEvent = Schema.decodeUnknownOption(nodeEventSchema);

export const allocateStreamId = (conn: ActiveNodeConnection): number => {
  const id = conn.nextStreamId;
  conn.nextStreamId = id >= 0x7fff_fffe ? 1 : id + 1;
  return id;
};

/** Per-key mutual exclusion map that automatically cleans up idle keys. */
export const makeKeyedLock = () => {
  const locks = new Map<string, { semaphore: Semaphore.Semaphore; waiters: number }>();
  return <A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      let entry = locks.get(key);
      if (entry === undefined) {
        entry = { semaphore: Semaphore.makeUnsafe(1), waiters: 0 };
        locks.set(key, entry);
      }
      entry.waiters += 1;
      const locked = entry;
      return locked.semaphore.withPermit(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            locked.waiters -= 1;
            if (locked.waiters === 0 && locks.get(key) === locked) {
              locks.delete(key);
            }
          }),
        ),
      );
    });
};

/** Synchronous `ws` message listener that routes frames into bounded connection queues. */
export const createInboundMessageListener = (input: {
  readonly conn: ActiveNodeConnection;
  readonly eventQueue: BoundedFrameQueue;
  readonly datagramQueue: BoundedFrameQueue;
  readonly runInConnection: (effect: Effect.Effect<void>) => void;
}): ((data: unknown, isBinary: boolean) => void) => {
  const { conn, eventQueue, datagramQueue, runInConnection } = input;
  return (data: unknown, isBinary: boolean) => {
    if (conn.closed) return;
    if (!isBinary) {
      conn.socket.close(NODE_WS_CLOSE_PROTOCOL_ERROR, "binary frames required");
      return;
    }
    const bytes = toUint8Array(data);
    if (bytes === undefined) {
      conn.socket.close(NODE_WS_CLOSE_PROTOCOL_ERROR, "invalid binary payload");
      return;
    }
    const decoded = decodeNodeFrame(bytes);
    if (!decoded.ok) {
      conn.socket.close(NODE_WS_CLOSE_PROTOCOL_ERROR, decoded.error.reason);
      return;
    }
    const frame = decoded.frame;
    if (frame.kind === "rpc-response") {
      resolveRpcResponseFrame(conn, frame);
      return;
    }
    if (frame.kind === "control-data" || frame.kind === "forward-data") {
      const entry = conn.streams.get(frame.streamId);
      if (entry === undefined || entry.closed || entry.peerClosed) return;
      const accepted = enqueueStreamIngressChunk(conn, entry, frame.payload);
      if (!accepted) {
        entry.closed = true;
        conn.streams.delete(frame.streamId);
        releaseStreamEntryBytes(conn, entry);
        Queue.shutdownUnsafe(entry.incoming);
        Queue.shutdownUnsafe(entry.wakeup);
        const closeKind = entry.kind === "control" ? "control-close" : "forward-close";
        runInConnection(
          sendBoundedFrame(conn, {
            kind: closeKind,
            streamId: frame.streamId,
            payload: new Uint8Array(0),
          }).pipe(
            logFailure("NodeWssHub: failed sending stream close after ingress overflow"),
            Effect.ignore,
          ),
        );
      }
      return;
    }
    if (frame.kind === "control-close" || frame.kind === "forward-close") {
      const entry = conn.streams.get(frame.streamId);
      if (entry === undefined) return;
      entry.peerClosed = true;
      Queue.offerUnsafe(entry.wakeup, undefined);
      return;
    }
    if (frame.kind === "event") {
      enqueueBoundedFrame(conn, eventQueue, frame);
      return;
    }
    if (frame.kind === "resource-datagram") {
      if (
        frame.payload.byteLength === 0 ||
        frame.payload.byteLength > RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES
      ) {
        return;
      }
      // Strictly route to the matching `(conn, streamId)` tunnel entry; sibling nodes and unknown
      // streamIds are dropped silently and never leak across runs.
      const tunnel = conn.resourceTunnels.get(frame.streamId);
      if (tunnel !== undefined && !tunnel.closedFlag) {
        Queue.offerUnsafe(tunnel.incoming, new Uint8Array(frame.payload));
      }
      enqueueBoundedFrame(conn, datagramQueue, frame);
    }
  };
};

/** Processes one decoded inbound `event` frame, persisting capabilities and notifying listeners. */
export const handleInboundEventFrame = (input: {
  readonly conn: ActiveNodeConnection;
  readonly frame: NodeFrame;
  readonly repo: ComputeNodesRepoService;
  readonly currentDate: Effect.Effect<Date>;
  readonly eventSubscribers: ReadonlySet<(envelope: NodeHubEventEnvelope) => Effect.Effect<void>>;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { conn, frame, repo, currentDate, eventSubscribers } = input;
    let parsed: unknown;
    try {
      parsed = decodeJsonPayload(frame.payload);
    } catch {
      return;
    }
    const decoded = decodeEvent(parsed);
    if (Option.isNone(decoded)) return;
    const event = decoded.value;
    const now = yield* currentDate;
    conn.lastHeartbeatAt = now;

    if (event.type === "heartbeat" && event.capabilities !== undefined) {
      conn.capabilities = event.capabilities;
      yield* repo
        .updateNodeCapabilities({
          nodeId: conn.nodeId,
          capabilities: event.capabilities,
          seenAt: now,
        })
        .pipe(logFailure("NodeWssHub: failed to persist heartbeat capabilities"), Effect.ignore);
    } else if (event.type === "image-cache-updated" && conn.capabilities !== null) {
      const updated = {
        ...conn.capabilities,
        cachedImageDigests: event.cachedImageDigests,
      };
      conn.capabilities = updated;
      yield* repo
        .updateNodeCapabilities({
          nodeId: conn.nodeId,
          capabilities: updated,
          seenAt: now,
        })
        .pipe(logFailure("NodeWssHub: failed to persist cached images"), Effect.ignore);
    }

    const envelope: NodeHubEventEnvelope = {
      nodeId: conn.nodeId,
      ownerUserId: conn.ownerUserId,
      event,
    };
    for (const subscriber of Array.from(eventSubscribers)) {
      yield* subscriber(envelope).pipe(
        logFailure("NodeWssHub: event subscriber failed"),
        Effect.ignore,
      );
    }
  });

/** Delivers one inbound `resource-datagram` frame to all active subscribers. */
export const handleInboundDatagramFrame = (input: {
  readonly conn: ActiveNodeConnection;
  readonly frame: NodeFrame;
  readonly datagramSubscribers: ReadonlySet<
    (envelope: NodeResourceDatagramEnvelope) => Effect.Effect<void>
  >;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { conn, frame, datagramSubscribers } = input;
    const envelope: NodeResourceDatagramEnvelope = {
      nodeId: conn.nodeId,
      ownerUserId: conn.ownerUserId,
      streamId: frame.streamId,
      datagram: new Uint8Array(frame.payload),
    };
    for (const subscriber of Array.from(datagramSubscribers)) {
      yield* subscriber(envelope).pipe(
        logFailure("NodeWssHub: resource datagram subscriber failed"),
        Effect.ignore,
      );
    }
  });

/** Sends one RPC request and awaits its response under one end-to-end deadline. */
export const callNodeRpc = (
  conn: ActiveNodeConnection,
  input: {
    readonly nodeId: string;
    readonly request: NodeRpcRequest;
    readonly timeout?: Duration.Input;
  },
): Effect.Effect<
  unknown,
  NodeOfflineError | NodeRpcError | NodeRpcTimeoutError | NodeStreamClosedError
> =>
  Effect.gen(function* () {
    const streamId = allocateStreamId(conn);
    const deferred = yield* Deferred.make<unknown, NodeOfflineError | Error>();
    const expectedTunnelAck =
      input.request.method === "resource-tunnel.configure"
        ? {
            runId: input.request.params.runId,
            streamId: input.request.params.streamId,
            keyGeneration: input.request.params.keyGeneration,
          }
        : input.request.method === "resource-tunnel.teardown"
          ? {
              runId: input.request.params.runId,
              streamId: input.request.params.streamId,
            }
          : undefined;
    conn.pendingRpcs.set(streamId, {
      method: input.request.method,
      ...(expectedTunnelAck === undefined ? {} : { expectedTunnelAck }),
      deferred,
    });

    const cleanup = Effect.sync(() => {
      conn.pendingRpcs.delete(streamId);
    });
    const timeout = input.timeout ?? DEFAULT_NODE_RPC_TIMEOUT;

    return yield* Effect.gen(function* () {
      yield* sendBoundedFrame(conn, {
        kind: "rpc-request",
        streamId,
        payload: encodeJsonPayload(input.request),
      });
      return yield* Deferred.await(deferred).pipe(
        Effect.mapError((error) =>
          error instanceof NodeOfflineError || error instanceof NodeRpcError
            ? error
            : new NodeRpcError({
                nodeId: input.nodeId,
                code: "rpc-failed",
                message: error.message,
              }),
        ),
      );
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new NodeRpcTimeoutError({
              nodeId: input.nodeId,
              method: input.request.method,
              message: `RPC '${input.request.method}' to node '${input.nodeId}' timed out.`,
            }),
          ),
      }),
      Effect.ensuring(cleanup),
    );
  });

/** Opens one scoped bidirectional multiplexed stream with byte-bounded ingress and liveness checks. */
export const openMultiplexedStream = (
  conn: ActiveNodeConnection,
  input: OpenNodeStreamInput,
): Effect.Effect<NodeMultiplexedStream, NodeStreamClosedError, Scope.Scope> =>
  Effect.gen(function* () {
    const streamId = allocateStreamId(conn);
    const incoming = yield* Queue.bounded<Uint8Array, Cause.Done>(1);
    const wakeup = yield* Queue.dropping<void>(1);
    const openKind = input.kind === "control" ? "control-open" : "forward-open";
    const dataKind = input.kind === "control" ? "control-data" : "forward-data";
    const closeKind = input.kind === "control" ? "control-close" : "forward-close";

    const entry: LiveStreamEntry = {
      streamId,
      kind: input.kind,
      incoming,
      wakeup,
      buffer: [],
      bufferBytes: 0,
      offeringBytes: 0,
      inSlotBytes: 0,
      peerClosed: false,
      closed: false,
    };

    const closeStream = Effect.gen(function* () {
      const wasOpen = !entry.closed;
      entry.closed = true;
      const removed = conn.streams.delete(streamId);
      releaseStreamEntryBytes(conn, entry);
      yield* Queue.shutdown(incoming).pipe(Effect.ignore);
      yield* Queue.shutdown(wakeup).pipe(Effect.ignore);
      if (wasOpen && removed && !conn.closed && conn.socket.readyState === WS_READY_STATE_OPEN) {
        yield* sendBoundedFrame(conn, {
          kind: closeKind,
          streamId,
          payload: new Uint8Array(0),
        }).pipe(Effect.ignore);
      }
    });

    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        conn.streams.set(streamId, entry);
        yield* FiberSet.run(
          conn.frameFibers,
          pumpStreamIngress(conn, entry).pipe(
            logFailure("NodeWssHub: stream ingress pump failed"),
            Effect.ignore,
          ),
        );
        yield* sendBoundedFrame(conn, {
          kind: openKind,
          streamId,
          payload: encodeJsonPayload(input.open),
        }).pipe(Effect.onError(() => closeStream));
      }),
      () => closeStream,
    );

    return {
      nodeId: input.nodeId,
      streamId,
      kind: input.kind,
      incoming,
      write: (chunk) =>
        Effect.suspend(() => {
          if (conn.closed || entry.closed || entry.peerClosed || !conn.streams.has(streamId)) {
            return Effect.fail(
              new NodeStreamClosedError({
                nodeId: input.nodeId,
                streamId,
                reason: "node stream is closed",
              }),
            );
          }
          return sendBoundedFrame(conn, {
            kind: dataKind,
            streamId,
            payload: chunk,
          });
        }),
      close: () => closeStream,
    } satisfies NodeMultiplexedStream;
  });

/**
 * Opens one scoped bidirectional WireGuard datagram channel on `conn` bound strictly to
 * `(conn.nodeId, conn.ownerUserId, streamId)`. Drops excess outbound datagrams if the shared WSS
 * send buffer exceeds `highWaterBytes` so UDP resource traffic can never stall control/RPC frames.
 */
export const openResourceTunnelChannel = (
  conn: ActiveNodeConnection,
  input: OpenNodeResourceTunnelInput,
): Effect.Effect<NodeResourceTunnelChannel, NodeStreamClosedError, Scope.Scope> =>
  Effect.gen(function* () {
    const streamId = input.streamId ?? allocateStreamId(conn);
    if (!Number.isInteger(streamId) || streamId < 1 || streamId > 0x7fff_ffff) {
      return yield* new NodeStreamClosedError({
        nodeId: input.nodeId,
        streamId: 0,
        reason: `Invalid resource tunnel streamId '${String(streamId)}'.`,
      });
    }
    if (conn.resourceTunnels.has(streamId)) {
      return yield* new NodeStreamClosedError({
        nodeId: input.nodeId,
        streamId,
        reason: `Resource tunnel streamId ${String(streamId)} is already active on node '${input.nodeId}'.`,
      });
    }

    const incoming = yield* Queue.dropping<Uint8Array, Cause.Done>(
      NODE_RESOURCE_TUNNEL_QUEUE_CAPACITY,
    );
    const closed = yield* Deferred.make<NodeResourceTunnelCloseReason>();
    const entry = {
      streamId,
      incoming,
      closed,
      closedFlag: false,
    };

    const closeChannel = Effect.sync(() => {
      if (entry.closedFlag) return;
      entry.closedFlag = true;
      if (conn.resourceTunnels.get(streamId) === entry) {
        conn.resourceTunnels.delete(streamId);
      }
      Deferred.doneUnsafe(closed, Exit.succeed("released" as const));
      Queue.endUnsafe(incoming);
    });

    yield* Effect.acquireRelease(
      Effect.suspend(() => {
        if (conn.closed || conn.socket.readyState !== WS_READY_STATE_OPEN) {
          return Effect.fail(
            new NodeStreamClosedError({
              nodeId: input.nodeId,
              streamId,
              reason: "node connection closed while opening resource tunnel",
            }),
          );
        }
        conn.resourceTunnels.set(streamId, entry);
        return Effect.void;
      }),
      () => closeChannel,
    );

    return {
      nodeId: input.nodeId,
      ownerUserId: input.ownerUserId,
      streamId,
      incoming,
      closed,
      close: () => closeChannel,
      send: (datagram) =>
        Effect.suspend(() => {
          if (
            conn.closed ||
            entry.closedFlag ||
            conn.socket.readyState !== WS_READY_STATE_OPEN ||
            conn.resourceTunnels.get(streamId) !== entry
          ) {
            return Effect.fail(
              new NodeStreamClosedError({
                nodeId: input.nodeId,
                streamId,
                reason: "node resource tunnel channel is closed",
              }),
            );
          }
          if (datagram.byteLength === 0) return Effect.void;
          if (datagram.byteLength > RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES) {
            return Effect.fail(
              new NodeStreamClosedError({
                nodeId: input.nodeId,
                streamId,
                reason: `Resource tunnel datagram (${String(datagram.byteLength)} bytes) exceeds ${String(RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES)} bytes.`,
              }),
            );
          }
          // Non-blocking UDP drop semantics when the shared WSS send buffer is already congested:
          // WireGuard handles datagram drops natively without starving RPC or control frames.
          if (conn.socket.bufferedAmount >= conn.liveness.highWaterBytes) {
            return Effect.void;
          }
          return sendBoundedFrame(conn, {
            kind: "resource-datagram",
            streamId,
            payload: datagram,
          });
        }),
    } satisfies NodeResourceTunnelChannel;
  });
