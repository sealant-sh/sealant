/**
 * The attach socket, `GET /v1/sessions/:sessionId/attach`, as a scoped duplex channel that keeps
 * its place across cuts. The wire frames are `sessionAttachServerFrameSchema` and
 * `sessionAttachClientFrameSchema` in `@sealant/api-contracts`:
 *
 *   server → client   binary = one output record; text `seq` = the next binary frame's sequence,
 *                     `error` = a client frame was refused, `end` = the session ended (then close)
 *   client → server   binary = input; text `resize` | `signal`
 *
 * One `Socket` dials a new WebSocket for each connection, its URL read when it dials: every
 * connection asks for the sequence after the last record delivered, so a socket closed without
 * `end` is reopened where it stopped, and a record replayed twice is dropped. The socket's writer
 * waits while it is reopening, so input sent across a cut is delivered once it is back.
 */
import {
  sessionAttachServerFrameSchema,
  type SessionAttachClientFrame,
  type SessionEnded,
} from "@sealant/api-contracts";
import {
  type Cause,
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

/** Cuts in a row with no record received before the attachment gives up. */
const MAX_RECONNECTS = 8;
const RECONNECT_FIRST = Duration.millis(100);
const RECONNECT_MAX = Duration.seconds(5);
const OPEN_TIMEOUT = Duration.seconds(10);

const reconnectDelay = (attempt: number): Effect.Effect<Duration.Duration> =>
  Effect.map(Random.nextBetween(0.8, 1.2), (factor) =>
    Duration.times(
      Duration.min(Duration.times(RECONNECT_FIRST, 2 ** attempt), RECONNECT_MAX),
      factor,
    ),
  );

const encoder = new TextEncoder();

export interface AttachTarget {
  readonly baseUrl: string;
  readonly sessionId: string;
  readonly ownerUserId: string;
  readonly fromSequence: bigint;
  readonly token: Redacted.Redacted | undefined;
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
  | { readonly kind: "cut"; readonly closeCode: number | undefined };

const closeCodeOf = (error: Socket.SocketError): number | undefined =>
  error.reason instanceof Socket.SocketCloseError ? error.reason.code : undefined;

export const attachSession = (
  target: AttachTarget,
): Effect.Effect<AttachedSession, SessionAttachError, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.gen(function* () {
    const { sessionId } = target;
    // The next sequence the consumer has not been given: what a reconnect asks for.
    const next = yield* Ref.make(target.fromSequence);
    const cuts = yield* Ref.make(0);
    // Unbounded, as the socket's own buffer is: a consumer that reads `exit` and not `output`
    // must not keep the `end` frame from being read.
    const output = yield* Queue.unbounded<SessionOutputChunk, SessionAttachError | Cause.Done>();
    const exit = yield* Deferred.make<SessionEnded, SessionAttachError>();
    const opened = yield* Deferred.make<void, SessionAttachError>();
    // Closing the scope ends `output` for a consumer still reading it.
    yield* Effect.addFinalizer(() => Queue.end(output));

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
        Effect.all([Queue.fail(output, error), Deferred.fail(exit, error)], { discard: true }),
      );

    /** One connection: frames until the session's `end` or the socket closes. */
    const connection: Effect.Effect<ConnectionEnd> = Effect.scoped(
      Effect.gen(function* () {
        const reader = yield* socket.reader;
        yield* Deferred.succeed(opened, undefined);
        // The sequence a `seq` frame named for the binary frame after it.
        let named: bigint | undefined;
        for (;;) {
          const frames = yield* reader.pull;
          for (const frame of frames) {
            if (typeof frame === "string") {
              const decoded = decodeServerFrame(frame);
              if (Option.isNone(decoded)) continue;
              const server = decoded.value;
              if (server.t === "seq") named = BigInt(server.sequence);
              else if (server.t === "error") {
                yield* Effect.logWarning(
                  "The control plane refused a frame on the attach socket",
                ).pipe(Effect.annotateLogs({ sessionId, message: server.message }));
              } else {
                const { t: _t, ...ended } = server;
                yield* Deferred.succeed(exit, ended);
                return { kind: "ended" } as const;
              }
              continue;
            }
            const wanted = yield* Ref.get(next);
            const sequence = named ?? wanted;
            named = undefined;
            // Replayed after a reconnect but already delivered: once is enough.
            if (sequence < wanted) continue;
            yield* Queue.offer(output, { sequence, data: frame });
            yield* Ref.set(next, sequence + 1n);
            yield* Ref.set(cuts, 0);
          }
        }
      }),
    ).pipe(
      Effect.catchTag("SocketError", (error) =>
        Effect.succeed<ConnectionEnd>({ kind: "cut", closeCode: closeCodeOf(error) }),
      ),
    );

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
            message: `Could not attach to session ${sessionId}${
              ended.closeCode === undefined ? "" : ` (close ${String(ended.closeCode)})`
            }.`,
            ...(ended.closeCode === undefined ? {} : { closeCode: ended.closeCode }),
          });
          yield* Deferred.fail(opened, error);
          yield* failWith(error);
          return;
        }
        const attempt = yield* Ref.getAndUpdate(cuts, (n) => n + 1);
        if (attempt >= MAX_RECONNECTS) {
          yield* failWith(
            new SessionAttachError({
              sessionId,
              message: `The attach socket for session ${sessionId} was cut ${String(attempt)} times in a row without output.`,
              ...(ended.closeCode === undefined ? {} : { closeCode: ended.closeCode }),
            }),
          );
          return;
        }
        yield* Effect.sleep(yield* reconnectDelay(attempt));
      }
    });
    yield* Effect.forkScoped(pump);
    yield* Deferred.await(opened);

    /** Sends a frame, or fails at once once the session has ended or the attachment failed. */
    const send = (frame: Uint8Array | string) =>
      Effect.raceFirst(
        writer.write(frame).pipe(
          Effect.mapError(
            (cause) =>
              new SessionAttachError({
                sessionId,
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
      output: Stream.fromQueue(output),
      // A copy: `WebSocket.send` refuses a view over a `SharedArrayBuffer`.
      write: (data) => send(typeof data === "string" ? encoder.encode(data) : new Uint8Array(data)),
      resize: (cols, rows) => control({ t: "resize", cols, rows }),
      signal: (signal) => control({ t: "signal", signal }),
      exit: Deferred.await(exit),
    } satisfies AttachedSession;
  });
