import { randomUUID } from "node:crypto";

import { ComputeNodesRepo, ControlPlaneEventBus, type ControlPlaneBusEvent } from "@sealant/db";
import { logFailure, servicesOf } from "@sealant/observability";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberSet,
  Layer,
  Queue,
  Result,
  Schedule,
  type Scope,
  Stream,
} from "effect";

import {
  closeSocketGracefully,
  completeDeferredVoid,
  drainBoundedFrameQueue,
  makeBoundedFrameQueue,
  releaseStreamEntryBytes,
  runNodeKeepAlive,
  sendBoundedFrame,
  shutdownBoundedFrameQueue,
  WS_READY_STATE_OPEN,
  type ActiveNodeConnection,
} from "./connection.js";
import {
  allocateStreamId,
  callNodeRpc,
  createInboundMessageListener,
  handleInboundDatagramFrame,
  handleInboundEventFrame,
  makeKeyedLock,
  openMultiplexedStream,
  openResourceTunnelChannel,
} from "./dispatch.js";
import {
  DEFAULT_NODE_HUB_INGRESS,
  DEFAULT_NODE_HUB_LIVENESS,
  NODE_WS_CLOSE_REPLACED,
  NODE_WS_CLOSE_REVOKED,
  NodeOfflineError,
  NodeOwnershipError,
  NodeWssClient,
  NodeWssHub,
  type NodeHubEventEnvelope,
  type NodeResourceDatagramEnvelope,
  type NodeWssHubService,
} from "./service.js";

const INBOUND_EVENT_QUEUE_CAPACITY = 64;
const INBOUND_DATAGRAM_QUEUE_CAPACITY = 256;

export const make: Effect.Effect<
  NodeWssHub["Service"],
  never,
  ComputeNodesRepo | ControlPlaneEventBus | Scope.Scope
> = Effect.gen(function* () {
  const repo = yield* ComputeNodesRepo;
  const bus = yield* ControlPlaneEventBus;
  const clock = yield* Clock.Clock;

  const active = new Map<string, ActiveNodeConnection>();
  const withNodeLock = makeKeyedLock();
  const eventSubscribers = new Set<(envelope: NodeHubEventEnvelope) => Effect.Effect<void>>();
  const datagramSubscribers = new Set<
    (envelope: NodeResourceDatagramEnvelope) => Effect.Effect<void>
  >();
  let nextGeneration = 1;

  const currentDate = Effect.map(clock.currentTimeMillis, (ms) => new Date(ms));

  const requireOwnedConnection = (
    nodeId: string,
    ownerUserId: string,
    organizationId?: string | null,
  ): Effect.Effect<ActiveNodeConnection, NodeOfflineError | NodeOwnershipError> =>
    Effect.suspend<ActiveNodeConnection, NodeOfflineError | NodeOwnershipError, never>(() => {
      const conn = active.get(nodeId);
      if (conn === undefined || conn.closed || conn.socket.readyState !== WS_READY_STATE_OPEN) {
        return Effect.fail(
          new NodeOfflineError({
            nodeId,
            message: `Compute node '${nodeId}' is offline.`,
          }),
        );
      }
      // Fail closed on owner mismatch (A27); organization-scoped nodes additionally authorize
      // callers presenting the matching organizationId.
      const authorized =
        conn.ownerUserId === ownerUserId ||
        (conn.scope === "organization" &&
          conn.organizationId !== null &&
          organizationId != null &&
          organizationId.length > 0 &&
          conn.organizationId === organizationId);
      if (!authorized) {
        return Effect.fail(
          new NodeOwnershipError({
            nodeId,
            message: `Compute node '${nodeId}' does not belong to the requesting owner.`,
          }),
        );
      }
      return Effect.succeed(conn);
    });

  /** Tears down a connection's local state; caller must hold `withNodeLock(conn.nodeId)`. */
  const tearDownConnectionLocked = (conn: ActiveNodeConnection): Effect.Effect<void> =>
    Effect.gen(function* () {
      conn.closed = true;
      const offlineError = new NodeOfflineError({
        nodeId: conn.nodeId,
        message: `Compute node '${conn.nodeId}' disconnected.`,
      });
      for (const [, pending] of conn.pendingRpcs) {
        Deferred.doneUnsafe(pending.deferred, Exit.fail(offlineError));
      }
      conn.pendingRpcs.clear();
      for (const [, entry] of conn.streams) {
        entry.closed = true;
        releaseStreamEntryBytes(conn, entry);
        yield* Queue.shutdown(entry.incoming).pipe(Effect.ignore);
        yield* Queue.shutdown(entry.wakeup).pipe(Effect.ignore);
      }
      conn.streams.clear();
      const tunnelCloseReason = conn.revoked
        ? ("revoked" as const)
        : conn.replaced
          ? ("replaced" as const)
          : ("disconnected" as const);
      for (const [, tunnel] of conn.resourceTunnels) {
        tunnel.closedFlag = true;
        Deferred.doneUnsafe(tunnel.closed, Exit.succeed(tunnelCloseReason));
        Queue.endUnsafe(tunnel.incoming);
      }
      conn.resourceTunnels.clear();

      // Only remove from active map and mark DB offline if no newer connection replaced us.
      if (conn.admitted && active.get(conn.nodeId)?.generation === conn.generation) {
        active.delete(conn.nodeId);
        if (!conn.replaced && !conn.revoked) {
          const at = yield* currentDate;
          yield* repo
            .markNodeOffline({
              nodeId: conn.nodeId,
              at,
              expectedConnectionId: conn.connectionId,
            })
            .pipe(logFailure("NodeWssHub: failed to mark node offline"), Effect.ignore);
        }
      }
    });

  /** Severs a locally connected node under its per-node lock (used by API revocation & PG bus). */
  const severNodeLocked = (
    nodeId: string,
    code: number,
    reason: string,
    flags: {
      readonly revoked?: boolean;
      readonly replaced?: boolean;
      readonly ignoreConnectionId?: string;
    } = {},
  ): Effect.Effect<boolean> =>
    withNodeLock(
      nodeId,
      Effect.gen(function* () {
        const conn = active.get(nodeId);
        if (conn === undefined) return false;
        if (
          flags.ignoreConnectionId !== undefined &&
          conn.connectionId === flags.ignoreConnectionId
        ) {
          return false;
        }
        if (flags.revoked) conn.revoked = true;
        if (flags.replaced) conn.replaced = true;
        yield* tearDownConnectionLocked(conn);
        yield* closeSocketGracefully(conn.socket, code, reason);
        return true;
      }),
    );

  /**
   * Reconciles a locally connected node against the current Postgres row under its per-node lock.
   * Retries transient DB read failures briefly; closes with 4001 on revocation/missing row or 1012
   * if Postgres no longer lists this socket's `connectionId` as active (ignoring delayed stale events).
   */
  const reconcileNodeFromDb = (
    nodeId: string,
    options?: { readonly ignoreIfConnectionId?: string },
  ): Effect.Effect<void> =>
    withNodeLock(
      nodeId,
      Effect.gen(function* () {
        const conn = active.get(nodeId);
        if (conn === undefined) return;
        if (
          options?.ignoreIfConnectionId !== undefined &&
          conn.connectionId === options.ignoreIfConnectionId
        ) {
          return;
        }
        const rowResult = yield* repo
          .getNodeById(nodeId)
          .pipe(
            Effect.retry({ times: 2, schedule: Schedule.spaced(Duration.millis(50)) }),
            logFailure("NodeWssHub: reconciliation DB lookup failed"),
            Effect.result,
          );
        if (Result.isFailure(rowResult)) return;
        const row = rowResult.success;
        if (row === undefined || row.revokedAt !== null) {
          conn.revoked = true;
          yield* tearDownConnectionLocked(conn);
          yield* closeSocketGracefully(conn.socket, NODE_WS_CLOSE_REVOKED, "revoked");
          return;
        }
        if (row.activeConnectionId !== conn.connectionId) {
          conn.replaced = true;
          yield* tearDownConnectionLocked(conn);
          yield* closeSocketGracefully(conn.socket, NODE_WS_CLOSE_REPLACED, "replaced");
        }
      }),
    );

  const handleControlPlaneEvent = (event: ControlPlaneBusEvent): Effect.Effect<void> => {
    if (event.type === "compute_node.revoked") {
      return reconcileNodeFromDb(event.nodeId);
    }
    if (event.type === "compute_node.connected") {
      return reconcileNodeFromDb(event.nodeId, { ignoreIfConnectionId: event.connectionId });
    }
    if (
      event.type === "resync" &&
      (event.reason === "listen-resumed" || event.reason === "lagged")
    ) {
      return Effect.forEach(Array.from(active.keys()), (nodeId) => reconcileNodeFromDb(nodeId), {
        discard: true,
      });
    }
    return Effect.void;
  };

  // Multi-replica control-plane event subscription: severs sockets revoked or replaced on any
  // sibling API replica immediately via Postgres LISTEN/NOTIFY (SLNT-1582, A24).
  yield* Stream.unwrap(bus.subscribe).pipe(
    Stream.runForEach((event) =>
      handleControlPlaneEvent(event).pipe(
        logFailure("NodeWssHub: failed handling control-plane event"),
        Effect.ignore,
      ),
    ),
    logFailure("NodeWssHub: control-plane event listener stopped"),
    Effect.forkScoped,
  );

  return NodeWssHub.of({
    attachConnection: Effect.fn("sealant.node.attach_connection")(function* (input) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          // Pause immediately so no early heartbeat/frame is lost while awaiting lock/DB admission.
          input.socket.pause?.();

          const closedDeferred = yield* Deferred.make<void>();
          const frameFibers = yield* FiberSet.make<void, never>();
          // Capture only ambient services — never the calling fiber's scope/span/memoMap (A22).
          const runInConnection = yield* FiberSet.runtime(frameFibers)().pipe(
            Effect.updateContext(servicesOf<never>),
          );
          const eventQueue = yield* makeBoundedFrameQueue("sliding", INBOUND_EVENT_QUEUE_CAPACITY);
          const datagramQueue = yield* makeBoundedFrameQueue(
            "dropping",
            INBOUND_DATAGRAM_QUEUE_CAPACITY,
          );

          const now = yield* currentDate;
          const conn: ActiveNodeConnection = {
            generation: nextGeneration++,
            connectionId: randomUUID(),
            nodeId: input.nodeId,
            ownerUserId: input.ownerUserId,
            scope: input.scope ?? "personal",
            organizationId: input.organizationId,
            socket: input.socket,
            liveness: input.liveness ?? DEFAULT_NODE_HUB_LIVENESS,
            ingress: input.ingress ?? DEFAULT_NODE_HUB_INGRESS,
            connectedAt: now,
            frameFibers,
            lastHeartbeatAt: now,
            capabilities: null,
            nextStreamId: 1,
            pendingIngressBytes: 0,
            pendingRpcs: new Map(),
            streams: new Map(),
            resourceTunnels: new Map(),
            admitted: false,
            closed: false,
            replaced: false,
            revoked: false,
          };

          const onMessage = createInboundMessageListener({
            conn,
            eventQueue,
            datagramQueue,
            runInConnection,
          });
          const onClose = () => completeDeferredVoid(closedDeferred);
          const onError = () => completeDeferredVoid(closedDeferred);
          let messageAttached = false;

          // Install close/error handlers and teardown finalizer IMMEDIATELY before any async work.
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              conn.socket.on("close", onClose);
              conn.socket.on("error", onError);
              if (conn.socket.readyState !== WS_READY_STATE_OPEN) {
                completeDeferredVoid(closedDeferred);
              }
            }),
            () =>
              Effect.gen(function* () {
                if (messageAttached) {
                  conn.socket.off("message", onMessage);
                }
                conn.socket.off("close", onClose);
                conn.socket.off("error", onError);
                yield* shutdownBoundedFrameQueue(conn, eventQueue);
                yield* shutdownBoundedFrameQueue(conn, datagramQueue);
                yield* withNodeLock(conn.nodeId, tearDownConnectionLocked(conn));
              }),
          );

          // Serialize admission against concurrent revocation/replacement for the same nodeId.
          const admitted = yield* withNodeLock(
            input.nodeId,
            Effect.gen(function* () {
              if (
                Deferred.isDoneUnsafe(closedDeferred) ||
                conn.socket.readyState !== WS_READY_STATE_OPEN
              ) {
                conn.closed = true;
                return false;
              }

              const seenAt = yield* currentDate;
              const marked = yield* repo
                .markNodeOnline({
                  nodeId: input.nodeId,
                  seenAt,
                  connectionId: conn.connectionId,
                })
                .pipe(Effect.result);

              if (Result.isFailure(marked) || marked.success === null) {
                if (Result.isFailure(marked)) {
                  yield* Effect.logWarning(
                    "NodeWssHub: refusing node connection after markNodeOnline failure",
                    marked.failure,
                  );
                }
                conn.revoked = true;
                conn.closed = true;
                yield* closeSocketGracefully(conn.socket, NODE_WS_CLOSE_REVOKED, "revoked").pipe(
                  logFailure("NodeWssHub: failed closing refused node socket"),
                  Effect.ignore,
                );
                return false;
              }

              if (
                Deferred.isDoneUnsafe(closedDeferred) ||
                conn.socket.readyState !== WS_READY_STATE_OPEN
              ) {
                conn.closed = true;
                yield* repo
                  .markNodeOffline({
                    nodeId: input.nodeId,
                    at: yield* currentDate,
                    expectedConnectionId: conn.connectionId,
                  })
                  .pipe(
                    logFailure("NodeWssHub: failed rolling back early-closed node"),
                    Effect.ignore,
                  );
                return false;
              }

              const previous = active.get(input.nodeId);
              conn.admitted = true;
              active.set(input.nodeId, conn);

              if (previous !== undefined) {
                previous.replaced = true;
                yield* tearDownConnectionLocked(previous);
                yield* closeSocketGracefully(
                  previous.socket,
                  NODE_WS_CLOSE_REPLACED,
                  "replaced",
                ).pipe(
                  logFailure("NodeWssHub: failed closing replaced node socket"),
                  Effect.ignore,
                );
              }

              conn.socket.on("message", onMessage);
              messageAttached = true;

              // Scoped bounded inbound drains + keepAlive (all observed before forking, A24).
              yield* drainBoundedFrameQueue(conn, eventQueue, (frame) =>
                handleInboundEventFrame({ conn, frame, repo, currentDate, eventSubscribers }),
              ).pipe(logFailure("NodeWssHub: inbound event drain failed"), Effect.forkScoped);
              yield* drainBoundedFrameQueue(conn, datagramQueue, (frame) =>
                handleInboundDatagramFrame({ conn, frame, datagramSubscribers }),
              ).pipe(logFailure("NodeWssHub: inbound datagram drain failed"), Effect.forkScoped);
              yield* runNodeKeepAlive(conn).pipe(
                logFailure("NodeWssHub: keepAlive fiber failed"),
                Effect.forkScoped,
              );

              // Only resume incoming frames once registration, handlers, and drains are live.
              conn.socket.resume?.();
              return true;
            }),
          );

          if (!admitted) return;
          yield* Deferred.await(closedDeferred);
        }),
      );
    }),

    disconnectNode: Effect.fn("sealant.node.disconnect_connection")(function* (
      nodeId,
      code = 1000,
      reason = "disconnected",
    ) {
      return yield* severNodeLocked(nodeId, code, reason, {
        revoked: code === NODE_WS_CLOSE_REVOKED,
      });
    }),

    isConnected: (nodeId) =>
      Effect.sync(() => {
        const conn = active.get(nodeId);
        return conn !== undefined && !conn.closed && conn.socket.readyState === WS_READY_STATE_OPEN;
      }),

    isResourceTunnelAttached: (nodeId, streamId) =>
      Effect.sync(() => {
        const conn = active.get(nodeId);
        return (
          conn !== undefined &&
          !conn.closed &&
          conn.socket.readyState === WS_READY_STATE_OPEN &&
          conn.resourceTunnels.has(streamId)
        );
      }),

    connectionInfo: (nodeId) =>
      Effect.sync(() => {
        const conn = active.get(nodeId);
        if (conn === undefined || conn.closed) return undefined;
        return {
          nodeId: conn.nodeId,
          ownerUserId: conn.ownerUserId,
          scope: conn.scope,
          organizationId: conn.organizationId,
          connectedAt: conn.connectedAt,
          lastHeartbeatAt: conn.lastHeartbeatAt,
          capabilities: conn.capabilities,
        };
      }),

    callRpc: Effect.fn("sealant.node.call_rpc")(function* (input) {
      const conn = yield* requireOwnedConnection(
        input.nodeId,
        input.ownerUserId,
        input.organizationId,
      );
      return yield* callNodeRpc(conn, input);
    }),

    openStream: Effect.fn("sealant.node.open_stream")(function* (input) {
      const conn = yield* requireOwnedConnection(
        input.nodeId,
        input.ownerUserId,
        input.organizationId,
      );
      return yield* openMultiplexedStream(conn, input);
    }),

    reserveResourceTunnelStreamId: Effect.fn("sealant.node.reserve_resource_tunnel_stream")(
      function* (input) {
        const conn = yield* requireOwnedConnection(
          input.nodeId,
          input.ownerUserId,
          input.organizationId,
        );
        for (let attempts = 0; attempts < 65_536; attempts += 1) {
          const candidate = allocateStreamId(conn);
          if (!conn.resourceTunnels.has(candidate) && !conn.streams.has(candidate)) {
            return candidate;
          }
        }
        return allocateStreamId(conn);
      },
    ),

    openResourceTunnel: Effect.fn("sealant.node.open_resource_tunnel")(function* (input) {
      const conn = yield* requireOwnedConnection(
        input.nodeId,
        input.ownerUserId,
        input.organizationId,
      );
      return yield* openResourceTunnelChannel(conn, input);
    }),

    sendResourceDatagram: Effect.fn("sealant.node.send_resource_datagram")(function* (input) {
      const conn = yield* requireOwnedConnection(
        input.nodeId,
        input.ownerUserId,
        input.organizationId,
      );
      yield* sendBoundedFrame(conn, {
        kind: "resource-datagram",
        streamId: input.streamId,
        payload: input.datagram,
      });
    }),

    subscribeEvents: (handler) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          eventSubscribers.add(handler);
        }),
        () =>
          Effect.sync(() => {
            eventSubscribers.delete(handler);
          }),
      ).pipe(Effect.asVoid),

    subscribeResourceDatagrams: (handler) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          datagramSubscribers.add(handler);
        }),
        () =>
          Effect.sync(() => {
            datagramSubscribers.delete(handler);
          }),
      ).pipe(Effect.asVoid),
  } satisfies NodeWssHubService);
});

export const layerNoDeps: Layer.Layer<NodeWssHub, never, ComputeNodesRepo | ControlPlaneEventBus> =
  Layer.effect(NodeWssHub, make);

export const layer: Layer.Layer<NodeWssHub, never, ComputeNodesRepo | ControlPlaneEventBus> =
  layerNoDeps;

/** Exposes an in-process {@link NodeWssHub} as a {@link NodeWssClient}. */
export const clientLayer: Layer.Layer<NodeWssClient, never, NodeWssHub> = Layer.effect(
  NodeWssClient,
  Effect.map(NodeWssHub, (hub) => NodeWssClient.of(hub)),
);
