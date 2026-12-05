/**
 * A live session as a WebSocket — `GET /v1/sessions/:sessionId/attach`, for `pty` and `pipe`
 * sessions alike.
 *
 * The DATA PLANE for terminals and for agents that speak a protocol over stdio. The
 * request/response verbs (input, resize, signal) each pay auth + DB + a short-lived daemon
 * connection per call — correct for control-plane actions, hopeless for keystrokes. This route
 * authenticates ONCE at the upgrade, opens ONE daemon control connection for the socket's
 * lifetime, follows the session's output journal on it (`session-output.ts`: replay from `from`,
 * then live, with a cursor older than the daemon's retained journal read from the run's record
 * first), and pumps frames both ways until either side closes.
 *
 * The wire protocol (subprotocol `sealant.attach.v1`) is `sessionAttachClientFrameSchema` and
 * `sessionAttachServerFrameSchema` in `@sealant/api-contracts`:
 *   server → client   binary frame = one output record (journal replay, then live)
 *   server → client   text frame   = `{"t":"ready","nextSequence":"n"}`, first, when the daemon's
 *                                      journal is read: records before n were written before the
 *                                      attach, so replay has caught up once they arrived
 *                                    | `{"t":"seq","sequence":"n"}`, the next binary frame's sequence
 *                                    | `{"t":"skipped","from":"n","to":"m"}`, records n..m-1 are
 *                                      gone from the journal
 *                                    | `{"t":"error","message":...}`, a refused client frame
 *                                    | `{"t":"heartbeat"}`, every 30 s while the socket is open
 *                                    | `{"t":"end","status":...,"exitCode":...}`, then close 1000
 *   client → server   binary frame = input: PTY keystrokes, or a pipe session's stdin
 *   client → server   text frame   = `{"t":"resize","cols":n,"rows":n}` | `{"t":"signal","signal":n}`
 *
 * A close without `end` (1011) means the output was cut and the session may still run: attach
 * again from the last sequence + 1. A settled session still attaches: its output, then `end`.
 *
 * Liveness: the server pings every 30 s and terminates a socket that missed a pong, so a client
 * gone without a close does not hold the daemon stream open. It sends a `heartbeat` frame as often,
 * the other way round: a ping never reaches a browser's or Node's `WebSocket` reader, and the
 * heartbeat lets a client tell a quiet session from a server that is gone. Output waits while more than 1 MiB
 * is unsent to the client, so a slow reader slows the journal read instead of the API's memory,
 * and a client that takes nothing for a minute is terminated (`web-sockets.ts`). Input reaches
 * the daemon in order, one write at a time; a client that sends faster than the session reads is
 * held back by the socket, never answered with an `error` for input the daemon had no room for.
 *
 * Auth: `Authorization: Bearer` on the upgrade (what the SDK sends), else `?token=` for a browser
 * `WebSocket`, which cannot send headers, and SDKs that predate the header. `session:read` opens
 * the socket; input, resize and signal take `session:input` as well, and are refused frame by
 * frame without it. A socket opened on a user access token is closed with 1008 once the token is
 * revoked or expires (`access-token-standing.ts`); reattaching with it is then refused.
 * Registered as a RAW route (HttpApi cannot express an upgrade).
 */
import type { IncomingMessage } from "node:http";

import { NodeHttpServerRequest } from "@effect/platform-node";
import {
  sessionAttachClientFrameSchema,
  type SessionAttachClientFrame,
  type SessionAttachServerFrame,
} from "@sealant/api-contracts";
import { linkedToRequest, logFailure, requestOpened } from "@sealant/observability";
import {
  DaemonSessionId,
  daemonSignalFromPosix,
  type SealantError,
  SealantRuntime,
  type SealantSession,
} from "@sealant/workspaces";
import {
  Cause,
  Effect,
  FiberSet,
  Layer,
  Option,
  Queue,
  Ref,
  Result,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { WebSocketServer } from "ws";

import { acceptWebSocket, boundedSend, keepAlive, WebSocketLiveness } from "../web-sockets.js";
import { upgradeHeadOf } from "../workspaces/forward-upgrade.js";
import { lapseMessage, untilTokenLapses } from "./access-token-standing.js";
import { connectToSessionDaemon, journalOutput, type SessionOutputItem } from "./session-output.js";
import { admitSessionRoute, mayDriveSession, parseCursor } from "./session-route.js";
import { resolveDaemonTarget, undeliverableSignalMessage } from "./sessions.module.js";

/** The attach sockets: `ws`'s defaults, as Effect's own upgrade had, with no client list kept. */
const attachSockets = new WebSocketServer({ noServer: true, clientTracking: false });

const decodeClientFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(sessionAttachClientFrameSchema),
);

const textFrame = (frame: SessionAttachServerFrame): string => JSON.stringify(frame);

/** Input frames held for the daemon before the socket stops being read. */
const INPUT_QUEUE_FRAMES = 32;

/** The most input one daemon write carries: far under sealantd's 8 MiB frame limit. */
const MAX_INPUT_WRITE_BYTES = 1024 * 1024;

/** Resizes and signals sent to the daemon at once, well under its 256 requests per connection. */
const MAX_CONTROL_IN_FLIGHT = 16;

/**
 * The input frames waiting, joined into as few writes as fit {@link MAX_INPUT_WRITE_BYTES}, in
 * order. A frame larger than that is cut into writes of at most that size: whole, a 9 MiB
 * `write()` would pass sealantd's 8 MiB frame limit and end the daemon connection.
 */
const joinInput = (frames: ReadonlyArray<Uint8Array>): ReadonlyArray<Uint8Array> => {
  const writes: Uint8Array[] = [];
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  const flush = () => {
    if (pending.length === 0) return;
    const [only] = pending;
    if (pending.length === 1 && only !== undefined) writes.push(only);
    else {
      const joined = new Uint8Array(pendingBytes);
      let offset = 0;
      for (const frame of pending) {
        joined.set(frame, offset);
        offset += frame.byteLength;
      }
      writes.push(joined);
    }
    pending = [];
    pendingBytes = 0;
  };
  const take = (piece: Uint8Array) => {
    if (pendingBytes + piece.byteLength > MAX_INPUT_WRITE_BYTES) flush();
    pending.push(piece);
    pendingBytes += piece.byteLength;
  };
  for (const frame of frames) {
    if (frame.byteLength <= MAX_INPUT_WRITE_BYTES) take(frame);
    else {
      for (let offset = 0; offset < frame.byteLength; offset += MAX_INPUT_WRITE_BYTES) {
        take(frame.subarray(offset, offset + MAX_INPUT_WRITE_BYTES));
      }
    }
  }
  flush();
  return writes;
};

/**
 * The socket frames for the session's output: `ready` with where the journal stood, each record as
 * a binary frame, a `seq` frame before the first and before any record that does not follow the
 * one before, `skipped` for records that are gone, and `end`.
 */
const toSocketFrames = <E, R>(
  output: Stream.Stream<SessionOutputItem, E, R>,
): Stream.Stream<string | Uint8Array, E, R> =>
  output.pipe(
    Stream.mapAccum(
      () => Option.none<bigint>(),
      (next, item): readonly [Option.Option<bigint>, ReadonlyArray<string | Uint8Array>] => {
        if (item.kind === "end") return [next, [textFrame({ t: "end", ...item.ended })]];
        if (item.kind === "ready") {
          return [next, [textFrame({ t: "ready", nextSequence: item.nextSequence.toString() })]];
        }
        if (item.kind === "skipped") {
          const skipped = textFrame({
            t: "skipped",
            from: item.from.toString(),
            to: item.to.toString(),
          });
          return [next, [skipped]];
        }
        const frames =
          Option.isSome(next) && next.value === item.sequence
            ? [item.data]
            : [textFrame({ t: "seq", sequence: item.sequence.toString() }), item.data];
        return [Option.some(item.sequence + 1n), frames];
      },
    ),
  );

export const SessionAttachRoute = HttpRouter.add(
  "GET",
  "/v1/sessions/:sessionId/attach",
  (request) =>
    Effect.gen(function* () {
      const admission = yield* admitSessionRoute(request, "session:read");
      if (admission.kind === "refused") return admission.response;
      const { session, principal, url } = admission;

      const from = parseCursor(
        url.searchParams.get(url.searchParams.has("fromSequence") ? "fromSequence" : "from"),
      );
      if (from === null) {
        return HttpServerResponse.text("from must be a decimal integer", { status: 400 });
      }
      const incoming: IncomingMessage = NodeHttpServerRequest.toIncomingMessage(request);
      const head = upgradeHeadOf(incoming);
      if (head === undefined) {
        return HttpServerResponse.text("Open this route as a WebSocket.", {
          status: 426,
          headers: { upgrade: "websocket" },
        });
      }
      const settled = session.status === "exited" || session.status === "failed";
      const daemonSessionId = session.daemonSessionId;
      if (!settled && (session.status !== "running" || daemonSessionId === null)) {
        return HttpServerResponse.text(
          `Session ${session.id} is not running (status: ${session.status}).`,
          { status: 409 },
        );
      }
      // A live session needs its daemon for input; a settled one replays from wherever its output
      // still is.
      const resolved = settled
        ? Result.succeed(undefined)
        : yield* Effect.result(resolveDaemonTarget(session.workspaceId));
      if (Result.isFailure(resolved)) {
        return HttpServerResponse.text(resolved.failure.message, { status: 500 });
      }
      const target = resolved.success;
      if (!settled && target === undefined) {
        return HttpServerResponse.text("The workspace runtime is not available.", {
          status: 409,
        });
      }
      const runtime = yield* SealantRuntime;
      const drives = !settled && mayDriveSession(principal);

      // Everything below is scoped: the client closing the socket ends the read loop, and
      // unwinding the scope tears down the daemon connection and its attachment, then waits for
      // the socket to close. Only then does the handler return: until the socket closes, the
      // request's raw socket is the WebSocket's, and a response written to it would corrupt it.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const connected =
            target === undefined
              ? yield* connectToSessionDaemon(session).pipe(
                  Effect.catch(() => Effect.succeed(Option.none<SealantSession>())),
                )
              : yield* runtime.connect(target, { muteEvents: true }).pipe(Effect.option);
          const raw = yield* acceptWebSocket(attachSockets, incoming, head);
          const liveness = yield* WebSocketLiveness;
          yield* keepAlive(raw, liveness.pingEvery);
          const send = boundedSend(raw, liveness);
          const write = (frame: string | Uint8Array | Socket.CloseEvent) =>
            Socket.isCloseEvent(frame)
              ? Effect.sync(() => raw.close(frame.code, frame.reason))
              : send(frame);
          if (!settled && Option.isNone(connected)) {
            yield* write(new Socket.CloseEvent(1011, "the session's daemon cannot be reached"));
            return;
          }
          const socket = yield* Socket.fromWebSocket(Effect.succeed(raw));
          // A write that fails means the socket is gone; the read loop below ends with it. The first
          // goes as the socket opens, so a client knows from the start that silence means it is
          // gone, rather than only after the first interval.
          yield* write(textFrame({ t: "heartbeat" })).pipe(
            Effect.andThen(Effect.sleep(liveness.pingEvery)),
            Effect.forever,
            Effect.ignore,
            logFailure("session attach heartbeat stopped"),
            Effect.forkScoped,
          );
          // The attach is set up: the request's span ends here, with the upgrade and the connect
          // beneath it. The socket's life is not the request's: each input frame's daemon call is
          // a short trace of its own, linked to the attach.
          const opened = yield* requestOpened(101);
          // A token that lapses ends the socket: the close wins the race below, and the scope
          // takes the output and every frame in flight with it.
          const lapsed =
            principal.token === undefined
              ? Effect.never
              : untilTokenLapses(principal.token).pipe(
                  Effect.flatMap((lapse) =>
                    write(new Socket.CloseEvent(1008, lapseMessage(lapse))).pipe(Effect.ignore),
                  ),
                );
          const attached = Effect.gen(function* () {
            // Daemon → client. The output ends with `end` and a clean close, or is cut and closes
            // without `end`, which ends the read loop below either way.
            yield* toSocketFrames(journalOutput(session, from ?? 0n, connected)).pipe(
              Stream.runForEach(write),
              Effect.matchCauseEffect({
                onSuccess: () => write(new Socket.CloseEvent(1000, "session settled")),
                onFailure: (cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.void
                    : Effect.logWarning("session attach output was cut").pipe(
                        Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) }),
                        Effect.andThen(
                          write(new Socket.CloseEvent(1011, "session output interrupted")),
                        ),
                      ),
              }),
              Effect.ignore,
              logFailure("session attach output stopped"),
              Effect.forkScoped,
            );

            // Client → server, on the held connection.
            const loggedInputFailure = yield* Ref.make(false);
            const refuse = (message: string) =>
              write(textFrame({ t: "error", message })).pipe(Effect.ignore);
            const refuseUndriven = (operation: string) =>
              refuse(
                settled
                  ? `The session has ${session.status}; it takes no ${operation}.`
                  : `This token lacks the session:input scope; it cannot send ${operation}.`,
              );
            const onDaemon = (
              operation: string,
              call: (
                daemon: SealantSession,
                daemonSessionId: string,
              ) => Effect.Effect<void, SealantError>,
            ): Effect.Effect<void> => {
              if (!drives || Option.isNone(connected) || daemonSessionId === null) {
                return refuseUndriven(operation);
              }
              return call(connected.value, daemonSessionId).pipe(
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    yield* refuse(`The daemon refused the ${operation}.`);
                    if (yield* Ref.getAndSet(loggedInputFailure, true)) return;
                    yield* Effect.logWarning(
                      "session attach: the daemon refused a client frame",
                    ).pipe(
                      Effect.annotateLogs({
                        sessionId: session.id,
                        operation,
                        error: String(error),
                      }),
                    );
                  }),
                ),
              );
            };
            const onControl = (frame: SessionAttachClientFrame): Effect.Effect<void> => {
              if (frame.t === "signal") {
                const signal = daemonSignalFromPosix(frame.signal);
                if (signal === undefined) return refuse(undeliverableSignalMessage(frame.signal));
                // A session's leader lives in sealantd's session registry, not its process one.
                return onDaemon("signal", (daemon, id) =>
                  daemon.signalSession(DaemonSessionId(id), signal),
                );
              }
              if (session.mode === "pipe") {
                return refuse("A pipe-mode session has no terminal to resize.");
              }
              return onDaemon("resize", (daemon, id) =>
                daemon.resizePty(id, frame.cols, frame.rows),
              );
            };
            // Input goes to the daemon in order, one write at a time: sealantd holds a session's
            // input until its leader has taken every byte, so writes side by side gain nothing,
            // can land out of order, and past 256 on one connection are refused. While the queue
            // is full the read loop stops pulling, the socket's reader pauses the connection once
            // 64 KiB wait unread, and TCP holds the sender back.
            const input = yield* Queue.bounded<Uint8Array>(INPUT_QUEUE_FRAMES);
            yield* Queue.takeAll(input).pipe(
              Effect.flatMap((frames) =>
                Effect.forEach(
                  joinInput(frames),
                  (data) => onDaemon("input", (daemon, id) => daemon.writeSessionInput(id, data)),
                  { discard: true },
                ),
              ),
              Effect.forever,
              Effect.ignore,
              logFailure("session attach input stopped"),
              Effect.forkScoped,
            );
            // A resize or signal does not wait behind input a program is not reading: Ctrl-C sent
            // as a signal must get through. Each runs on its own fiber, at most
            // MAX_CONTROL_IN_FLIGHT at once; past that the read loop waits for one to finish.
            const controls = yield* Semaphore.make(MAX_CONTROL_IN_FLIGHT);
            const inFlight = yield* FiberSet.make();
            const onFrame = (data: string | Uint8Array): Effect.Effect<void> => {
              if (typeof data !== "string") {
                // A live session's daemon is connected (else the socket closed with 1011 above).
                return drives
                  ? Queue.offer(input, data).pipe(Effect.asVoid)
                  : refuseUndriven("input");
              }
              const control = Option.match(decodeClientFrame(data), {
                onNone: () => refuse("Unknown control frame: expected resize or signal."),
                onSome: onControl,
              });
              return controls
                .take(1)
                .pipe(
                  Effect.andThen(
                    FiberSet.run(
                      inFlight,
                      control.pipe(
                        logFailure("session attach frame failed"),
                        Effect.ensuring(controls.release(1)),
                      ),
                      { startImmediately: true },
                    ),
                  ),
                  Effect.asVoid,
                );
            };

            // Every close, clean or not, fails the pull, which ends the loop and, with the scope,
            // the output and the input still queued.
            const { pull } = yield* socket.reader;
            yield* pull.pipe(
              Effect.flatMap((frames) => Effect.forEach(frames, onFrame, { discard: true })),
              Effect.forever,
              Effect.ignore,
            );
          });
          yield* Effect.raceFirst(attached, lapsed).pipe(linkedToRequest(opened));
        }),
      ).pipe(Effect.catchTag("SocketNeverOpened", () => Effect.void));

      return HttpServerResponse.empty();
    }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());
