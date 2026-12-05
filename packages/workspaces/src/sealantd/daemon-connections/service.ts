import { Context, Duration, Effect } from "effect";

import { type SealantError, type SealantSession, type SealantTarget } from "../runtime/service.js";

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
>()("@sealant/workspaces/sealantd/daemon-connections/DaemonConnections") {}
