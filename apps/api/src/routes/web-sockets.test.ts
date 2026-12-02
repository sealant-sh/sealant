/**
 * The WebSocket routes' liveness and backpressure, over fake sockets the test drives: a client is
 * pinged and terminated once it misses a pong, never while it answers; a frame waits while the
 * client has more than the high-water mark unsent and goes once it takes some; a client that takes
 * nothing for the stall limit is terminated and the send fails; a frame for a closed socket is
 * dropped without waiting.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { WebSocket } from "ws";

import {
  boundedSend,
  keepAlive,
  type PingedSocket,
  type SendingSocket,
  SocketStalled,
} from "./web-sockets.js";

/** A socket whose pongs, buffer and close the test controls. */
const fakeSocket = () => {
  const listeners = new Map<string, Set<() => void>>();
  const emit = (event: string) => {
    for (const listener of listeners.get(event) ?? []) listener();
  };
  const sent: string[] = [];
  const callbacks: Array<() => void> = [];
  const state = { readyState: WebSocket.OPEN as number, bufferedAmount: 0, pings: 0 };
  const socket: PingedSocket & SendingSocket = {
    get readyState() {
      return state.readyState;
    },
    get bufferedAmount() {
      return state.bufferedAmount;
    },
    ping: () => {
      state.pings += 1;
    },
    terminate: () => {
      state.readyState = WebSocket.CLOSED;
      emit("close");
    },
    send: (data, _options, callback) => {
      sent.push(typeof data === "string" ? data : Buffer.from(data).toString());
      callbacks.push(() => callback());
    },
    on: (event: string, listener: () => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    off: (event: string, listener: () => void) => {
      listeners.get(event)?.delete(listener);
    },
  };
  return {
    socket,
    state,
    sent,
    pong: () => emit("pong"),
    /** The client took every byte sent so far: each send's callback runs. */
    drain: () => {
      state.bufferedAmount = 0;
      for (const callback of callbacks.splice(0)) callback();
    },
  };
};

describe("keepAlive", () => {
  it.effect("pings every interval while the client answers", () =>
    Effect.gen(function* () {
      const fake = fakeSocket();
      yield* keepAlive(fake.socket, "30 seconds");
      for (let round = 0; round < 5; round += 1) {
        yield* TestClock.adjust("30 seconds");
        fake.pong();
      }

      expect(fake.state.pings).toBe(5);
      expect(fake.state.readyState).toBe(WebSocket.OPEN);
    }).pipe(Effect.scoped),
  );

  it.effect("terminates a client that missed a pong", () =>
    Effect.gen(function* () {
      const fake = fakeSocket();
      yield* keepAlive(fake.socket, "30 seconds");
      yield* TestClock.adjust("30 seconds");
      fake.pong();
      yield* TestClock.adjust("30 seconds");
      // Gone without a close: no pong for this ping.
      expect(fake.state.readyState).toBe(WebSocket.OPEN);
      yield* TestClock.adjust("30 seconds");

      expect(fake.state.pings).toBe(2);
      expect(fake.state.readyState).toBe(WebSocket.CLOSED);
    }).pipe(Effect.scoped),
  );
});

describe("boundedSend", () => {
  it.effect("holds a frame while the client has too much unsent, and sends it once it drains", () =>
    Effect.gen(function* () {
      const fake = fakeSocket();
      const send = boundedSend(fake.socket, { highWaterBytes: 1024, stallLimit: "1 minute" });
      yield* send("a");
      fake.state.bufferedAmount = 4096;
      const waiting = yield* Effect.forkChild(send("b"));
      yield* TestClock.adjust("30 seconds");
      expect(fake.sent).toEqual(["a"]);

      fake.drain();
      yield* Fiber.join(waiting);
      expect(fake.sent).toEqual(["a", "b"]);
    }),
  );

  it.effect("terminates a client that takes nothing for the stall limit", () =>
    Effect.gen(function* () {
      const fake = fakeSocket();
      const send = boundedSend(fake.socket, { highWaterBytes: 1024, stallLimit: "1 minute" });
      fake.state.bufferedAmount = 4096;
      const waiting = yield* Effect.forkChild(Effect.exit(send("b")));
      yield* TestClock.adjust("61 seconds");

      const exit = yield* Fiber.join(waiting);
      expect(exit).toEqual(Exit.fail(new SocketStalled()));
      expect(fake.state.readyState).toBe(WebSocket.CLOSED);
      expect(fake.sent).toEqual([]);
    }),
  );

  it.effect("drops a frame, without waiting, once the socket has closed", () =>
    Effect.gen(function* () {
      const fake = fakeSocket();
      const send = boundedSend(fake.socket, { highWaterBytes: 1024, stallLimit: "1 minute" });
      fake.state.bufferedAmount = 4096;
      const waiting = yield* Effect.forkChild(send("b"));
      yield* Effect.yieldNow;
      fake.socket.terminate();
      yield* Fiber.join(waiting);
      yield* send("c");

      expect(fake.sent).toEqual([]);
    }),
  );
});
