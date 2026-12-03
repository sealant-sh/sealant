/**
 * Warm control connections to workspace daemons, for the control plane's short request/response
 * calls: a keystroke, a resize, a signal, a bind, a re-plan. Each used to dial its own connection
 * (a `docker exec` bridge, a TLS handshake, a WebSocket upgrade) and close it again.
 *
 * sealantd runs up to 256 requests side by side on one control connection, keeping order only
 * where it matters: a process's or a session's requests one after another, and the capture
 * commands in one line of their own. Past 256 it refuses the rest, and every answer shares the
 * connection's one outbound queue with the events it forwards. So rather than one shared
 * connection per daemon, each daemon gets a small pool: a call borrows a connection to itself,
 * calls at once run on connections of their own (up to `DAEMON_CONNECTION_LIMITS.perDaemon`), and
 * calls one after another reuse one.
 *
 * Only request/response calls borrow (`DaemonRpc`). sealantd sends every event to every control
 * connection, so a pooled connection drains its events to nowhere; anything that reads events,
 * attaches to a session's output or forwards a port opens a connection of its own with
 * `SealantRuntime.connect`.
 */
import { logFailure } from "@sealant/observability";
import {
  Cause,
  Context,
  Duration,
  Effect,
  Equal,
  Exit,
  Hash,
  Layer,
  Pool,
  RcMap,
  Stream,
} from "effect";
import * as Scope from "effect/Scope";

import {
  SealantRuntime,
  type SealantError,
  type SealantSession,
  type SealantTarget,
  SealantUnexpectedError,
  TransportError,
} from "./runtime.js";

/** One daemon to reach: the runtime instance it belongs to, and how to reach it. */
export interface DaemonAddress {
  /**
   * The run whose executor the daemon is. A relaunch is a new run, so it never inherits the
   * connections of the executor before it, even at the same socket path or URL.
   */
  readonly instance: string;
  readonly target: SealantTarget;
}

/** The calls a pooled connection serves: each one request and its answer, reading no events. */
export type DaemonRpc = Pick<
  SealantSession,
  | "health"
  | "capabilities"
  | "listSessions"
  | "openSession"
  | "closeSession"
  | "resizePty"
  | "writeSessionInput"
  | "signalProcess"
  | "signalSession"
  | "bindMount"
  | "captureStatus"
  | "captureReplan"
>;

export interface DaemonConnectionsService {
  /**
   * Runs `use` over a connection borrowed from the daemon's pool, opening one when none is free.
   * The connection goes back to the pool afterwards, unless `use` failed in a way that leaves it
   * unusable (a transport failure, an unexpected SDK failure, a defect, or interruption, which can
   * leave a request in flight): then it is closed, and the next call gets a new one. A daemon's
   * answer, a refusal included, keeps it.
   */
  readonly withSession: <A, E, R>(
    address: DaemonAddress,
    use: (daemon: DaemonRpc) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SealantError, R>;
  /**
   * Closes the idle connections to every daemon of `instance` now; connections in use close when
   * their call ends. For an executor that is stopping: its pool would otherwise wait out its idle
   * time.
   */
  readonly evict: (instance: string) => Effect.Effect<void>;
}

/**
 * How many connections one daemon gets, and how long one may sit idle. A daemon whose
 * connections all sit idle this long has its pool closed.
 */
export const DAEMON_CONNECTION_LIMITS = {
  perDaemon: 4,
  idle: Duration.seconds(60),
} as const;

export class DaemonConnections extends Context.Service<
  DaemonConnections,
  DaemonConnectionsService
>()("@sealant/workspaces/sealantd/DaemonConnections") {
  static readonly make: Effect.Effect<
    DaemonConnections["Service"],
    never,
    SealantRuntime | Scope.Scope
  > = Effect.gen(function* () {
    const runtime = yield* SealantRuntime;

    const connect = (target: SealantTarget) =>
      Effect.gen(function* () {
        const session = yield* runtime.connect(target);
        // The daemon sends this connection every event of every process. Nothing here reads them,
        // so they are drained, and the drain ending says the daemon closed the connection.
        let lost = false;
        yield* session.events.pipe(
          Stream.runDrain,
          Effect.ignore,
          logFailure("daemon connection event drain failed"),
          Effect.ensuring(
            Effect.sync(() => {
              lost = true;
            }),
          ),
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
  static readonly layer: Layer.Layer<DaemonConnections, never, SealantRuntime> = Layer.effect(
    this,
    this.make,
  );
}

interface PooledConnection {
  readonly rpc: DaemonRpc;
  /** The daemon closed the connection (its event drain ended). */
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
  }
};
