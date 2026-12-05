import type { IncomingMessage } from "node:http";

/**
 * The WebSocket routes' shared plumbing, over `ws` itself rather than Effect's `request.upgrade`:
 * Effect's socket hides the `ws` it wraps, so it cannot ping, and its writer sends without regard
 * to what the client has not yet taken.
 *
 * - {@link acceptWebSocket} upgrades the request on one of our own `WebSocketServer`s, and closes
 *   the socket with the scope. A route that accepts this way returns only once the socket has
 *   closed: until then the request's raw socket is the WebSocket's.
 * - {@link keepAlive} pings the client every {@link PING_EVERY} and terminates a socket that did
 *   not answer the last ping, so a client that vanished without a close (a laptop that slept, a
 *   dropped NAT mapping) does not hold the daemon stream behind it open for good.
 * - {@link boundedSend} waits while more than {@link SEND_HIGH_WATER_BYTES} are unsent, so the
 *   route reads its upstream no faster than the client takes bytes, and terminates a socket that
 *   takes nothing for {@link SEND_STALL_LIMIT}.
 */
import { logFailure } from "@sealant/observability";
import { Context, Duration, Effect, Schedule, Schema, type Scope } from "effect";
import { WebSocket, type WebSocketServer } from "ws";

/** How often a socket is pinged; one that has not answered the ping before is taken for dead. */
export const PING_EVERY = Duration.seconds(30);

/** Unsent bytes past which {@link boundedSend} waits for the client to take some. */
export const SEND_HIGH_WATER_BYTES = 1024 * 1024;

/** How long {@link boundedSend} waits for a client that takes nothing before giving it up. */
export const SEND_STALL_LIMIT = Duration.seconds(60);

/** How the routes keep their sockets alive and bounded; a test shortens it. */
export interface WebSocketLivenessSettings {
  readonly pingEvery: Duration.Input;
  readonly highWaterBytes: number;
  readonly stallLimit: Duration.Input;
}

export const WebSocketLiveness = Context.Reference<WebSocketLivenessSettings>(
  "@sealant/api/routes/web-sockets/WebSocketLiveness",
  {
    defaultValue: () => ({
      pingEvery: PING_EVERY,
      highWaterBytes: SEND_HIGH_WATER_BYTES,
      stallLimit: SEND_STALL_LIMIT,
    }),
  },
);

/** Without a bound `ws` waits 30 s for the peer to answer a close. */
const CLOSE_GRACE = Duration.millis(1_500);

export class SocketNeverOpened extends Schema.TaggedError<SocketNeverOpened>()(
  "SocketNeverOpened",
  {},
) {}

/** The client took nothing for {@link SEND_STALL_LIMIT}; the socket was terminated. */
export class SocketStalled extends Schema.TaggedError<SocketStalled>()("SocketStalled", {}) {}

/** Succeeds once `socket` has closed. */
export const socketClosed = (socket: WebSocket) =>
  Effect.callback<void>((resume) => {
    if (socket.readyState === WebSocket.CLOSED) return resume(Effect.void);
    const onClose = () => resume(Effect.void);
    socket.once("close", onClose);
    return Effect.sync(() => socket.off("close", onClose));
  });

/** Closes `socket` with `code`, terminating it if the client does not answer within a grace. */
export const closeWithinGrace = (socket: WebSocket, code: number, reason: string) =>
  Effect.suspend(() => {
    if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
    return socketClosed(socket).pipe(
      Effect.timeoutOrElse({
        duration: CLOSE_GRACE,
        orElse: () =>
          Effect.sync(() => socket.terminate()).pipe(Effect.andThen(socketClosed(socket))),
      }),
    );
  });

/** Holds a freshly upgraded socket's frames until a reader takes them (`Socket.fromWebSocket`). */
export const pauseUntilRead = (socket: WebSocket): void => {
  socket.pause();
};

/**
 * Upgrades `request` on `server`, with `head` the bytes Node delivered past the request head
 * (`upgradeHeadOf`), and closes the socket (1011 if it is still open) when the scope closes.
 * `prepare` runs as the upgrade completes, before any frame can arrive: by default it pauses the
 * socket until a reader takes its frames. An `error` event is always heard: `ws` closes the socket
 * itself after a protocol error, and an unheard one would take the whole process down.
 */
export const acceptWebSocket = (
  server: WebSocketServer,
  request: IncomingMessage,
  head: Buffer,
  prepare: (socket: WebSocket) => void = pauseUntilRead,
): Effect.Effect<WebSocket, SocketNeverOpened, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<WebSocket, SocketNeverOpened>((resume) => {
      const raw = request.socket;
      const onClose = () => resume(Effect.fail(new SocketNeverOpened()));
      if (raw.destroyed) return onClose();
      raw.once("close", onClose);
      server.handleUpgrade(request, raw, head, (socket) => {
        raw.off("close", onClose);
        socket.on("error", () => {});
        prepare(socket);
        resume(Effect.succeed(socket));
      });
      return Effect.sync(() => raw.off("close", onClose));
    }),
    (socket) => closeWithinGrace(socket, 1011, "ended"),
  );

/** The side of a `ws` socket {@link keepAlive} drives. */
export interface PingedSocket {
  readonly readyState: number;
  ping(): void;
  terminate(): void;
  on(event: "pong", listener: () => void): unknown;
  off(event: "pong", listener: () => void): unknown;
}

/**
 * Pings `socket` every `every` for as long as the scope lives, and terminates it when the last
 * ping went unanswered. Terminating closes it, which ends whatever reads it.
 */
export const keepAlive = (
  socket: PingedSocket,
  every: Duration.Input = PING_EVERY,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    let answered = true;
    const onPong = () => {
      answered = true;
    };
    socket.on("pong", onPong);
    yield* Effect.addFinalizer(() => Effect.sync(() => socket.off("pong", onPong)));
    const check = Effect.sync(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (!answered) {
        socket.terminate();
        return;
      }
      answered = false;
      try {
        socket.ping();
      } catch {
        // Closing under us: the close ends the socket's readers anyway.
      }
    });
    yield* check.pipe(
      Effect.repeat(Schedule.spaced(every)),
      Effect.delay(every),
      logFailure("A WebSocket's liveness check stopped"),
      Effect.forkScoped,
    );
  });

/** The side of a `ws` socket {@link boundedSend} drives. */
export interface SendingSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(
    data: string | Uint8Array,
    options: { readonly binary: boolean },
    callback: (error?: Error) => void,
  ): void;
  terminate(): void;
  on(event: "close", listener: () => void): unknown;
}

export interface BoundedSendOptions {
  readonly highWaterBytes?: number;
  readonly stallLimit?: Duration.Input;
}

/**
 * Sends frames on `socket`, each once fewer than `highWaterBytes` wait unsent: a frame for a
 * client that is slow to read waits for it, so the caller reads its own source no faster. A
 * client that takes nothing for `stallLimit` is terminated, and the send fails with
 * {@link SocketStalled}. A frame for a socket that has closed is dropped: its reader sees the
 * close.
 */
export const boundedSend = (socket: SendingSocket, options: BoundedSendOptions = {}) => {
  const highWater = options.highWaterBytes ?? SEND_HIGH_WATER_BYTES;
  const stallLimit = options.stallLimit ?? SEND_STALL_LIMIT;
  let waiting: Array<() => void> = [];
  const wake = () => {
    const woken = waiting;
    waiting = [];
    for (const check of woken) check();
  };
  socket.on("close", wake);
  const hasRoom = () => socket.readyState !== WebSocket.OPEN || socket.bufferedAmount <= highWater;
  // Every frame's send callback runs once its bytes are written out, which is when room comes.
  const room = Effect.callback<void>((resume) => {
    const check = () => (hasRoom() ? resume(Effect.void) : waiting.push(check));
    check();
    return Effect.sync(() => {
      waiting = waiting.filter((waiter) => waiter !== check);
    });
  });
  const stalled = () =>
    Effect.sync(() => socket.terminate()).pipe(Effect.andThen(Effect.fail(new SocketStalled())));
  return (data: string | Uint8Array): Effect.Effect<void, SocketStalled> =>
    Effect.suspend(() =>
      hasRoom()
        ? Effect.void
        : room.pipe(Effect.timeoutOrElse({ duration: stallLimit, orElse: stalled })),
    ).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          socket.send(data, { binary: typeof data !== "string" }, wake);
        }),
      ),
    );
};
