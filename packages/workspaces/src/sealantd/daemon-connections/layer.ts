import { logFailure } from "@sealant/observability";
import { Cause, Effect, Equal, Exit, Hash, Layer, Pool, RcMap } from "effect";
import * as Scope from "effect/Scope";

import {
  SealantRuntime,
  type SealantError,
  type SealantSession,
  type SealantTarget,
  SealantUnexpectedError,
  TransportError,
} from "../runtime/service.js";
import {
  DAEMON_CONNECTION_LIMITS,
  type DaemonAddress,
  DaemonConnections,
  type DaemonRpc,
} from "./service.js";

export const make: Effect.Effect<
  DaemonConnections["Service"],
  never,
  SealantRuntime | Scope.Scope
> = Effect.gen(function* () {
  const runtime = yield* SealantRuntime;

  const connect = (target: SealantTarget) =>
    Effect.gen(function* () {
      const session = yield* runtime.connect(target, { muteEvents: true });
      // A muted connection's events end at once, so its close is watched instead: it says the
      // daemon or the transport ended the connection.
      let lost = false;
      yield* session.closed.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lost = true;
          }),
        ),
        logFailure("A pooled daemon connection's close watch failed"),
        Effect.forkScoped,
      );
      return { rpc: rpcOf(session), lost: () => lost } satisfies PooledConnection;
    });

  const pools = yield* RcMap.make({
    lookup: (key: DaemonKey) =>
      Pool.makeWithTTL({
        acquire: connect(key.address.target),
        min: 0,
        max: DAEMON_CONNECTION_LIMITS.perDaemon,
        timeToLive: DAEMON_CONNECTION_LIMITS.idle,
      }),
    idleTimeToLive: DAEMON_CONNECTION_LIMITS.idle,
  });

  const withSession = <A, E, R>(
    address: DaemonAddress,
    use: (daemon: DaemonRpc) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | SealantError, R> =>
    Effect.scopedWith((scope) =>
      RcMap.get(pools, new DaemonKey(address)).pipe(
        Scope.provide(scope),
        Effect.flatMap((pool) => borrow(pool, use)),
      ),
    );

  const evict = Effect.fn("sealant.daemon.evict_connections")(function* (instance: string) {
    const keys = yield* RcMap.keys(pools);
    yield* Effect.forEach(
      [...keys].filter((key) => key.address.instance === instance),
      (key) => RcMap.invalidate(pools, key),
      { discard: true },
    );
  });

  return DaemonConnections.of({ withSession, evict });
});

/** Pools over whichever `SealantRuntime` the root provides; closes every connection with it. */
export const layer: Layer.Layer<DaemonConnections, never, SealantRuntime> = Layer.effect(
  DaemonConnections,
  make,
);

interface PooledConnection {
  readonly rpc: DaemonRpc;
  /** The daemon or the transport closed the connection. */
  readonly lost: () => boolean;
}

type DaemonPool = Pool.Pool<PooledConnection, SealantError>;

const rpcOf = (session: SealantSession): DaemonRpc => ({
  health: session.health,
  capabilities: session.capabilities,
  listSessions: session.listSessions,
  openSession: session.openSession,
  closeSession: session.closeSession,
  resizePty: session.resizePty,
  writeSessionInput: session.writeSessionInput,
  signalProcess: session.signalProcess,
  signalSession: session.signalSession,
  bindMount: session.bindMount,
  captureStatus: session.captureStatus,
  captureReplan: session.captureReplan,
});

/**
 * A connection closed by its daemon while it sat in the pool (a restart, an idle timeout at a
 * proxy) is never handed out: it is closed and the next is borrowed, a new one when none is left.
 * The stale one stays leased until then, so it is not handed to anyone else either.
 */
const borrow = <A, E, R>(
  pool: DaemonPool,
  use: (daemon: DaemonRpc) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SealantError, R> =>
  Pool.use(pool, (connection) =>
    connection.lost()
      ? Pool.invalidate(pool, connection).pipe(Effect.andThen(borrow(pool, use)))
      : use(connection.rpc).pipe(
          Effect.onExit((exit) =>
            leavesConnectionUnusable(exit) ? Pool.invalidate(pool, connection) : Effect.void,
          ),
        ),
  );

/**
 * Whether a call's end leaves its connection unfit for the next. Interrupted, a request may still
 * be in flight, and the daemon would answer it before the next caller's. A transport failure, or
 * an SDK failure nothing classified, says nothing good about the connection. A daemon's own
 * refusal (`SealantControlError`) and the caller's own failures leave it as it was.
 */
const leavesConnectionUnusable = (exit: Exit.Exit<unknown, unknown>): boolean =>
  Exit.isFailure(exit) &&
  (Cause.hasInterrupts(exit.cause) ||
    Cause.hasDies(exit.cause) ||
    exit.cause.reasons.some(
      (reason) =>
        Cause.isFailReason(reason) &&
        (reason.error instanceof TransportError || reason.error instanceof SealantUnexpectedError),
    ));

/**
 * A pool's key: equal for the same daemon of the same instance. It carries the first caller's
 * target, whose connect material (`prepare`, a bearer) is what every connection in the pool opens
 * with; a later caller's is the same daemon's, so it is not compared.
 */
class DaemonKey implements Equal.Equal {
  readonly id: string;

  constructor(readonly address: DaemonAddress) {
    this.id = `${address.instance}\u0000${targetIdentity(address.target)}`;
  }

  [Equal.symbol](that: Equal.Equal): boolean {
    return that instanceof DaemonKey && that.id === this.id;
  }

  [Hash.symbol](): number {
    return Hash.string(this.id);
  }
}

/** Where a target reaches its daemon, never its credentials. */
const targetIdentity = (target: SealantTarget): string => {
  switch (target.kind) {
    case "docker-exec":
      return `docker-exec\u0000${target.containerId}\u0000${target.socketPath}`;
    case "unix-socket":
      return `unix-socket\u0000${target.socketPath}`;
    case "websocket":
      return `websocket\u0000${target.url}`;
    case "duplex":
      return `duplex\u0000${target.identity}`;
  }
};
