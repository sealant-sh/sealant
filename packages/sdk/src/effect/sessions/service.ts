/**
 * `Sessions`: interactive `pty` and `pipe` sessions as Effects. The request/response verbs
 * (`write`, `resize`, `signal`) suit a control action; a terminal or a process that speaks a
 * protocol over stdio attaches instead (`attach`): one held socket, both ways, that survives a cut.
 */
import type {
  CreateSessionAsUserRequest,
  CreateSessionRequest,
  ListSessionsQuery,
  ListSessionsResponse,
  SessionEnded,
  SessionWire,
} from "@sealant/api-contracts";
import { Context, type Effect, type Option, type Redacted, type Scope, type Stream } from "effect";

import type { EndpointError } from "../endpoint.js";
import type {
  SealantStreamRefusedError,
  SealantTransportError,
  SessionAttachError,
  SessionEndedError,
} from "../errors.js";

/** One output record of a session: its journal sequence and its bytes, exactly as recorded. */
export interface SessionOutputChunk {
  readonly sequence: bigint;
  readonly data: Uint8Array;
  /**
   * Set when records before this one are gone: the records from `skippedFrom` up to before
   * `sequence` could not be sent (the session's output journal rotated them away before a
   * `fromSequence` older than it or a reader that fell behind it, the run's record lost them, or
   * the run's output budget withheld their bytes). Absent when this record follows the one
   * before, or the sequence asked for.
   *
   * The session's last chunk has no bytes when output was skipped just before it ended: it says
   * only that the records from `skippedFrom` up to before `sequence` are gone, and no record
   * `sequence` follows.
   */
  readonly skippedFrom?: bigint;
}

/** A POSIX signal number: 2 is `SIGINT`, 15 `SIGTERM`. */
export type SessionSignal = number;

type Owned<T> = Omit<T, "ownerUserId">;

export interface OutputOptions {
  /** The first journal sequence to read (inclusive). Default 0: the session's whole output. */
  readonly fromSequence?: bigint | undefined;
}

export interface AttachOptions {
  /** The first journal sequence to replay (inclusive). Default 0: the session's whole output. */
  readonly fromSequence?: bigint | undefined;
  /** Whose session. Default: `ActingOwner`, else the configured owner. */
  readonly ownerUserId?: string | undefined;
  /**
   * Attach with this access token instead of the configured key: `session:read` watches, and
   * `session:input` as well lets `write`, `resize` and `signal` through.
   */
  readonly accessToken?: Redacted.Redacted | undefined;
  /**
   * Cuts in a row, each before a record arrived, after which the attachment gives up with
   * `SessionAttachError` (`reason: "disconnected"`). Default 8, about 16 seconds of backoff.
   * `Infinity` keeps reopening every 5 seconds or so for as long as the scope lasts: for a
   * supervised attachment that should ride out a control plane deploy.
   */
  readonly maxReconnects?: number | undefined;
}

/**
 * A session attached over one WebSocket, for as long as the scope it was attached in. A socket
 * closed without the session's `end` frame (a deploy, a dropped connection) is reopened from the
 * sequence after the last one received, so `output` carries every record once, in order, across
 * cuts. Input sent while the socket is reopening waits for it.
 */
export interface AttachedSession {
  readonly sessionId: string;
  /**
   * Output records: the replay from `fromSequence`, then live, ending when the session ends. One
   * consumer: each record is delivered once. It holds a bounded number of unread records and
   * fails with `SessionAttachError` once its reader falls further behind; `exit` and input are
   * not held up by a reader that is slow or gone.
   */
  readonly output: Stream.Stream<SessionOutputChunk, SessionAttachError>;
  /**
   * Where the replay ends: the journal sequence the session's next record took when the
   * attachment was opened, so every record before it was already written (`0n`: none was). The
   * replay has caught up once `output` has delivered, or skipped, the records before it. Compare
   * it with chunk sequences only, never with a run's `outputHighWater`, which counts something
   * else.
   *
   * `None` when the control plane does not say: one that predates it, or a settled session
   * replayed from the run's record, whose output ends with its `end`. It settles on the first
   * frame received, or once the attachment ends or fails, and a reconnect never changes it.
   * Against a control plane that predates it, an idle session attached at the end of its output
   * receives no frame, so this waits until output arrives: bound it with a timeout there.
   */
  readonly replayTarget: Effect.Effect<Option.Option<bigint>>;
  /** Keystrokes for a `pty` session, stdin for a `pipe` one. A string is sent as UTF-8. */
  readonly write: (
    data: Uint8Array | string,
  ) => Effect.Effect<void, SessionEndedError | SessionAttachError>;
  /** Resizes a `pty` session's terminal; the control plane refuses it for a `pipe` session. */
  readonly resize: (
    cols: number,
    rows: number,
  ) => Effect.Effect<void, SessionEndedError | SessionAttachError>;
  /** Delivers a signal to the session's leader. */
  readonly signal: (
    signal: SessionSignal,
  ) => Effect.Effect<void, SessionEndedError | SessionAttachError>;
  /**
   * How the session ended, once the control plane says it did (its `end` frame). Fails with
   * `SessionAttachError` when the socket could not be kept open, at once (close code 1008) when
   * the control plane closed it because the credential was revoked or expired.
   */
  readonly exit: Effect.Effect<SessionEnded, SessionAttachError>;
}

export type SessionReadError = EndpointError<"sessions", "getSession">;

export interface SessionsShape {
  readonly open: (
    request: Owned<CreateSessionRequest>,
  ) => Effect.Effect<SessionWire, EndpointError<"sessions", "createSession">>;
  /** Opens a session whose leader runs as a Linux user (see `workspaceProcessUserSchema`). */
  readonly openAsUser: (
    request: Owned<CreateSessionAsUserRequest>,
  ) => Effect.Effect<SessionWire, EndpointError<"sessions", "createSessionAsUser">>;
  readonly get: (sessionId: string) => Effect.Effect<SessionWire, SessionReadError>;
  readonly list: (
    query?: Owned<ListSessionsQuery>,
  ) => Effect.Effect<ListSessionsResponse, EndpointError<"sessions", "listSessions">>;
  /** Sends input in one request. */
  readonly write: (
    sessionId: string,
    data: Uint8Array | string,
  ) => Effect.Effect<void, EndpointError<"sessions", "sendSessionInput">>;
  readonly resize: (
    sessionId: string,
    cols: number,
    rows: number,
  ) => Effect.Effect<void, EndpointError<"sessions", "resizeSession">>;
  readonly signal: (
    sessionId: string,
    signal: SessionSignal,
  ) => Effect.Effect<void, EndpointError<"sessions", "signalSession">>;
  /** Hangs up the session; answers once the control plane has asked it to end. */
  readonly close: (
    sessionId: string,
  ) => Effect.Effect<SessionWire, EndpointError<"sessions", "closeSession">>;
  /**
   * Output over the session's SSE stream: from `fromSequence`, then live, ending at the session's
   * `end`. A body cut without `end`, or one that sends nothing (not even its keep-alive) for 45
   * seconds, is reopened from the next sequence, with backoff; after ten cuts in a row with
   * nothing received, each within 30 seconds of its connection opening, the stream fails with the
   * last.
   */
  readonly output: (
    sessionId: string,
    options?: OutputOptions,
  ) => Stream.Stream<SessionOutputChunk, SealantStreamRefusedError | SealantTransportError>;
  /** Attaches over the socket for the scope's lifetime (see {@link AttachedSession}). */
  readonly attach: (
    sessionId: string,
    options?: AttachOptions,
  ) => Effect.Effect<AttachedSession, SessionAttachError, Scope.Scope>;
}

export class Sessions extends Context.Service<Sessions, SessionsShape>()(
  "@sealant/sdk/effect/sessions/Sessions",
) {}
