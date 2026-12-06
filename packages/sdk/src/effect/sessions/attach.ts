/**
 * The attach socket, `GET /v1/sessions/:sessionId/attach`, as a scoped duplex channel that keeps
 * its place across cuts. The wire frames are `sessionAttachServerFrameSchema` and
 * `sessionAttachClientFrameSchema` in `@sealant/api-contracts`:
 *
 *   server → client   binary = one output record; text `ready` = where the journal stood as the
 *                     socket opened, `seq` = the next binary frame's sequence,
 *                     `skipped` = records the journal no longer holds were passed over,
 *                     `error` = a client frame was refused, `heartbeat` = the server is there,
 *                     `end` = the session ended (then close)
 *   client → server   binary = input; text `resize` | `signal`
 *
 * One `Socket` dials a new WebSocket for each connection, its URL read when it dials: every
 * connection asks for the sequence after the last record delivered, so a socket closed without
 * `end` is reopened where it stopped, and a record replayed twice is dropped. A record whose
 * sequence is past the one asked for carries `skippedFrom`: the records between are gone, and so
 * does the record after a `skipped` frame. Records skipped just before the session's `end` get a
 * chunk of their own with no bytes. The socket's writer waits while it is reopening, so input sent
 * across a cut is delivered once it is back. A close with 1008 (the credential was revoked or
 * expired) is not reopened. A connection that stayed open for {@link HEALTHY_CONNECTION} before
 * it was cut starts the count of cuts in a row again, so a session held open for hours behind a
 * proxy that closes idle sockets is not given up on. Past `maxReconnects` cuts in a row (default
 * {@link MAX_RECONNECTS}, about 16 s of backoff) the attachment gives up; `Infinity` keeps
 * reopening every {@link RECONNECT_MAX} or so for as long as the scope lasts. Every
 * `SessionAttachError` says why in its `reason`.
 *
 * A server gone without a close (a host lost, a network cut) leaves a WebSocket open with nothing
 * arriving, until the operating system gives up on it many minutes later. A control plane that
 * sends `heartbeat` frames sends one every 30 s; once a connection has had one, hearing nothing for
 * {@link HEARTBEAT_SILENCE} cuts it, and it is reopened like any other cut. A connection that has
 * had no heartbeat (an older control plane sends none) waits for as long as the session is quiet.
 *
 * `replayTarget` is the first connection's `ready`, or none once any other frame comes first (a
 * control plane that predates it, or a replay from the run's record) or the attachment ends. A
 * connection cut before its first frame leaves it to the next. A frame refusing input (`error`)
 * says nothing about the replay and does not settle it.
 *
 * `output` holds at most {@link MAX_QUEUED_RECORDS} unread records and {@link MAX_QUEUED_BYTES} unread
 * bytes. The socket is read whether or not anyone reads `output`, so `end` always reaches `exit`; a
 * reader that falls further behind gets an error on `output` instead of a process that grows
 * without bound, and `exit`, `write`, `resize` and `signal` carry on. A chunk that would not fit,
 * the empty one naming output skipped before `end` included, is never dropped silently.
 */
import {
  sessionAttachServerFrameSchema,
  type SessionAttachClientFrame,
  type SessionEnded,
} from "@sealant/api-contracts";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Option,
  Queue,
  Random,
  Redacted,
  Ref,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { Socket } from "effect/socket";

import { SessionAttachError, SessionEndedError } from "../errors.js";
import type { AttachedSession, SessionOutputChunk } from "./service.js";

const decodeServerFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(sessionAttachServerFrameSchema),
);

/**
 * The most output records `output` holds unread: room for sealantd's whole retained journal (two
 * 16 MiB segments) replayed in 4 KiB reads with nobody reading yet.
 */
export const MAX_QUEUED_RECORDS = 8192;

/**
 * The most bytes `output` holds unread: twice sealantd's whole retained journal, so a full replay
 * fits with nobody reading yet, where 8192 pipe reads of 64 KiB would otherwise hold 512 MiB.
 */
export const MAX_QUEUED_BYTES = 64 * 1024 * 1024;

/** The close code the control plane ends a socket with once its credential no longer stands. */
const POLICY_VIOLATION = 1008;

/** Cuts in a row with no record received before the attachment gives up, unless told otherwise. */
export const MAX_RECONNECTS = 8;
/** A connection open this long before it was cut was healthy: the count of cuts starts again. */
const HEALTHY_CONNECTION = Duration.seconds(30);
const RECONNECT_FIRST = Duration.millis(100);
const RECONNECT_MAX = Duration.seconds(5);
const OPEN_TIMEOUT = Duration.seconds(10);
/** Three heartbeats missed: the server is taken for gone. */
const HEARTBEAT_SILENCE = Duration.seconds(90);

const reconnectDelay = (attempt: number): Effect.Effect<Duration.Duration> =>
  Effect.map(Random.nextBetween(0.8, 1.2), (factor) =>
    Duration.times(
      Duration.min(Duration.times(RECONNECT_FIRST, 2 ** attempt), RECONNECT_MAX),
      factor,
    ),
  );

const encoder = new TextEncoder();

/** A `ready` frame's journal sequence, or none when it is not a decimal integer. */
const journalSequence = (decimal: string): Option.Option<bigint> =>
  /^\d+$/.test(decimal) ? Option.some(BigInt(decimal)) : Option.none();

export interface AttachTarget {
  readonly baseUrl: string;
  readonly sessionId: string;
  readonly ownerUserId: string;
  readonly fromSequence: bigint;
  readonly token: Redacted.Redacted | undefined;
  /** Cuts in a row before giving up. Default {@link MAX_RECONNECTS}; `Infinity` never gives up. */
  readonly maxReconnects?: number | undefined;
}

/** The socket's URL for a connection that starts at `from`. The token never goes in it. */
const attachUrl = (target: AttachTarget, from: bigint): string => {
  const url = new URL(
    `/v1/sessions/${encodeURIComponent(target.sessionId)}/attach`,
    target.baseUrl,
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("fromSequence", from.toString());
  url.searchParams.set("ownerUserId", target.ownerUserId);
  return url.toString();
};

/** How one connection ended: the session's `end`, or a close or failure without it. */
type ConnectionEnd =
  | { readonly kind: "ended" }
  | {
      readonly kind: "cut";
      readonly closeCode: number | undefined;
      readonly closeReason: string | undefined;
    };

const cutBy = (error: Socket.SocketError): ConnectionEnd =>
  error.reason instanceof Socket.SocketCloseError
    ? { kind: "cut", closeCode: error.reason.code, closeReason: error.reason.closeReason }
    : { kind: "cut", closeCode: undefined, closeReason: undefined };

export const attachSession = (
  target: AttachTarget,
): Effect.Effect<AttachedSession, SessionAttachError, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.gen(function* () {
    const { sessionId } = target;
    const maxReconnects = target.maxReconnects ?? MAX_RECONNECTS;
    // The next sequence the consumer has not been given: what a reconnect asks for.
    const next = yield* Ref.make(target.fromSequence);
    const cuts = yield* Ref.make(0);
    // Where records a `skipped` frame said are gone began, until a record or `end` says so.
    let skippedFrom: bigint | undefined;
    // When the connection being read opened, for telling a healthy one from one that failed at once.
    let openedAt: number | undefined;
    // Bounded, and never waited on: a consumer that reads `exit` and not `output` must not keep
    // the `end` frame from being read. A record that finds it full fails `output` instead.
    const output = yield* Queue.dropping<SessionOutputChunk, SessionAttachError | Cause.Done>(
      MAX_QUEUED_RECORDS,
    );
    // Once `output` has failed for a reader that fell behind, records are no longer queued.
    let overflowed = false;
    // The bytes queued in `output` and not yet handed to its reader.
    let queuedBytes = 0;
    const exit = yield* Deferred.make<SessionEnded, SessionAttachError>();
    const opened = yield* Deferred.make<void, SessionAttachError>();
    // Settled once, by the first frame or the attachment's end; later settles are no-ops.
    const replayTarget = yield* Deferred.make<Option.Option<bigint>>();
    const noReplayTarget = Deferred.succeed(replayTarget, Option.none());
    // Closing the scope ends `output` for a consumer still reading it, and settles `replayTarget`
    // for one still waiting on it.
    yield* Effect.addFinalizer(() => Effect.andThen(Queue.end(output), noReplayTarget));

    const socket = yield* Socket.makeWebSocket(
      Effect.map(Ref.get(next), (from) => attachUrl(target, from)),
      {
        openTimeout: OPEN_TIMEOUT,
        ...(target.token === undefined
          ? {}
          : { headers: { authorization: `Bearer ${Redacted.value(target.token)}` } }),
      },
    );
    const writer = yield* socket.writer;

    // `output` first: a holder that ends the attachment once `exit` settles closes the scope, and
    // the scope's `Queue.end` must not beat the error to `output`.
    const failWith = (error: SessionAttachError) =>
      Effect.uninterruptible(
        Effect.all([Queue.fail(output, error), Deferred.fail(exit, error), noReplayTarget], {
          discard: true,
        }),
      );

    /**
     * Queue `chunk` for the reader, or fail `output` once the reader is too far behind to take it:
     * it must attach again from `wanted`, the first sequence it has not been given.
     */
    const enqueue = (chunk: SessionOutputChunk, wanted: bigint) =>
      Effect.gen(function* () {
        if (overflowed) return;
        const size = chunk.data.length;
        queuedBytes += size;
        if (queuedBytes <= MAX_QUEUED_BYTES && (yield* Queue.offer(output, chunk))) return;
        queuedBytes -= size;
        overflowed = true;
        yield* Queue.fail(
          output,
          new SessionAttachError({
            sessionId,
            reason: "overflow",
            message: `The reader of session ${sessionId}'s output fell more than ${String(MAX_QUEUED_RECORDS)} records or ${String(MAX_QUEUED_BYTES / (1024 * 1024))} MiB behind; attach again from sequence ${String(wanted)}.`,
          }),
        );
      });

    /** One connection: frames until the session's `end` or the socket closes. */
    const connection: Effect.Effect<ConnectionEnd> = Effect.scoped(
      Effect.gen(function* () {
        const reader = yield* socket.reader;
        openedAt = yield* Clock.currentTimeMillis;
        yield* Deferred.succeed(opened, undefined);
        // The sequence a `seq` frame named for the binary frame after it.
        let named: bigint | undefined;
        // Whether this connection's server sends heartbeats, so silence from it means it is gone.
        let heartbeats = false;
        for (;;) {
          const pulled = heartbeats
            ? yield* reader.pull.pipe(Effect.timeoutOption(HEARTBEAT_SILENCE))
            : Option.some(yield* reader.pull);
          if (Option.isNone(pulled)) {
            yield* Effect.logWarning(
              "The attach socket went quiet past its heartbeats; attaching again",
            ).pipe(Effect.annotateLogs({ sessionId }));
            return { kind: "cut", closeCode: undefined, closeReason: undefined } as const;
          }
          for (const frame of pulled.value) {
            if (typeof frame === "string") {
              const decoded = decodeServerFrame(frame);
              if (Option.isNone(decoded)) continue;
              const server = decoded.value;
              // Says nothing about the output, and does not settle the replay.
              if (server.t === "heartbeat") {
                heartbeats = true;
                continue;
              }
              if (server.t === "ready") {
                yield* Deferred.succeed(replayTarget, journalSequence(server.nextSequence));
                continue;
              }
              if (server.t !== "error") yield* noReplayTarget;
              if (server.t === "seq") named = BigInt(server.sequence);
              else if (server.t === "skipped") {
                const to = BigInt(server.to);
                const wanted = yield* Ref.get(next);
                if (to > wanted) {
                  skippedFrom ??= wanted;
                  yield* Ref.set(next, to);
                  yield* Ref.set(cuts, 0);
                }
              } else if (server.t === "error") {
                yield* Effect.logWarning(
                  "The control plane refused a frame on the attach socket",
                ).pipe(Effect.annotateLogs({ sessionId, message: server.message }));
              } else {
                // Records skipped just before the end are said by a chunk with no bytes.
                if (skippedFrom !== undefined) {
                  const sequence = yield* Ref.get(next);
                  yield* enqueue({ sequence, data: new Uint8Array(0), skippedFrom }, skippedFrom);
                  skippedFrom = undefined;
                }
                const { t: _t, ...ended } = server;
                yield* Deferred.succeed(exit, ended);
                return { kind: "ended" } as const;
              }
              continue;
            }
            yield* noReplayTarget;
            const wanted = yield* Ref.get(next);
            const sequence = named ?? wanted;
            named = undefined;
            // Replayed after a reconnect but already delivered: once is enough.
            if (sequence < wanted) continue;
            const from = skippedFrom ?? (sequence > wanted ? wanted : undefined);
            skippedFrom = undefined;
            const chunk: SessionOutputChunk =
              from === undefined
                ? { sequence, data: frame }
                : { sequence, data: frame, skippedFrom: from };
            yield* enqueue(chunk, wanted);
            yield* Ref.set(next, sequence + 1n);
            yield* Ref.set(cuts, 0);
          }
        }
      }),
    ).pipe(Effect.catchTag("SocketError", (error) => Effect.succeed(cutBy(error))));

    const pump: Effect.Effect<void> = Effect.gen(function* () {
      for (;;) {
        const ended = yield* connection;
        if (ended.kind === "ended") {
          yield* Queue.end(output);
          return;
        }
        const everOpened = yield* Deferred.isDone(opened);
        if (!everOpened) {
          const error = new SessionAttachError({
            sessionId,
            reason: "initial-connect",
            message: `Could not attach to session ${sessionId}${
              ended.closeCode === undefined ? "" : ` (close ${String(ended.closeCode)})`
            }.`,
            ...(ended.closeCode === undefined ? {} : { closeCode: ended.closeCode }),
          });
          yield* Deferred.fail(opened, error);
          yield* failWith(error);
          return;
        }
        if (ended.closeCode === POLICY_VIOLATION) {
          // The credential was revoked or expired: reopening would be refused every time.
          yield* failWith(
            new SessionAttachError({
              sessionId,
              reason: "revoked",
              message: `The control plane closed the attach socket for session ${sessionId}: ${
                ended.closeReason === undefined || ended.closeReason === ""
                  ? "its credential no longer admits it"
                  : ended.closeReason
              }`,
              closeCode: POLICY_VIOLATION,
            }),
          );
          return;
        }
        // A connection that stayed open a while was healthy whatever cut it (a proxy that closes
        // idle sockets, a deploy): only cuts in quick succession count to the limit.
        const now = yield* Clock.currentTimeMillis;
        if (openedAt !== undefined && now - openedAt >= Duration.toMillis(HEALTHY_CONNECTION)) {
          yield* Ref.set(cuts, 0);
        }
        openedAt = undefined;
        const attempt = yield* Ref.getAndUpdate(cuts, (n) => n + 1);
        if (attempt >= maxReconnects) {
          yield* failWith(
            new SessionAttachError({
              sessionId,
              reason: "disconnected",
              message: `The attach socket for session ${sessionId} was cut ${String(attempt)} times in a row without output.`,
              ...(ended.closeCode === undefined ? {} : { closeCode: ended.closeCode }),
            }),
          );
          return;
        }
        yield* Effect.sleep(yield* reconnectDelay(attempt));
      }
    });
    // A defect ends the pump without ending `output`, `exit` or `opened`: it fails all three, so
    // nobody waits on an attachment whose socket is no longer read.
    const failedUnexpectedly = (cause: Cause.Cause<never>) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
      const error = new SessionAttachError({
        sessionId,
        reason: "defect",
        message: `The attachment to session ${sessionId} failed unexpectedly; attach again.`,
        // The defect itself, so whoever reports this error still sees what went wrong.
        cause: Cause.squash(cause),
      });
      return Effect.andThen(Deferred.fail(opened, error), failWith(error));
    };
    yield* Effect.forkScoped(pump.pipe(Effect.catchCause(failedUnexpectedly)));
    yield* Deferred.await(opened);

    /** Sends a frame, or fails at once once the session has ended or the attachment failed. */
    const send = (frame: Uint8Array | string) =>
      Effect.raceFirst(
        writer.write(frame).pipe(
          Effect.mapError(
            (cause) =>
              new SessionAttachError({
                sessionId,
                reason: "write-failed",
                message: `Could not write to session ${sessionId}'s attach socket.`,
                cause,
              }),
          ),
        ),
        Deferred.await(exit).pipe(
          Effect.flatMap((ended) => Effect.fail(new SessionEndedError({ sessionId, ended }))),
        ),
      );

    const control = (frame: SessionAttachClientFrame) => send(JSON.stringify(frame));

    return {
      sessionId,
      output: Stream.fromQueue(output).pipe(
        Stream.tap((chunk) =>
          Effect.sync(() => {
            queuedBytes -= chunk.data.length;
          }),
        ),
      ),
      // A copy: `WebSocket.send` refuses a view over a `SharedArrayBuffer`.
      write: (data) => send(typeof data === "string" ? encoder.encode(data) : new Uint8Array(data)),
      resize: (cols, rows) => control({ t: "resize", cols, rows }),
      signal: (signal) => control({ t: "signal", signal }),
      exit: Deferred.await(exit),
      replayTarget: Deferred.await(replayTarget),
    } satisfies AttachedSession;
  });
