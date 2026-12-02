/**
 * `Sessions.output` over a scripted output stream: output the control plane says is gone
 * (`skipped`) reaches the reader, on the next chunk or, when the session ends right after it, on a
 * last chunk of its own; a stream that sends nothing, not even its keep-alive, is taken for dead
 * and reopened; a connection that stayed open a while does not count toward the cuts that end the
 * stream, and cuts in quick succession still do.
 */
import { describe, expect, it } from "@effect/vitest";
import { type Cause, Effect, Fiber, Layer, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";

import {
  scriptedControlPlane,
  sseResponse,
  type EventConnection,
} from "../control-plane.fixture.js";
import { WebSocketConstructorLayer } from "../websocket.js";
import * as SessionsLayer from "./layer.js";
import { Sessions, type SessionOutputChunk } from "./service.js";

const PATH = "/v1/sessions/ses_1/output/stream";

const output = (sequence: number, text: string) =>
  `event: output\nid: ${String(sequence)}\ndata: ${Buffer.from(text).toString("base64")}\n\n`;
const skipped = (from: number, to: number) =>
  `event: skipped\ndata: ${JSON.stringify({ from: String(from), to: String(to) })}\n\n`;
const END = 'event: end\ndata: {"status":"exited","exitCode":0}\n\n';
const PING = ": ping\n\n";

/** A chunk as the test compares it: its bytes as text. */
const shown = (chunk: SessionOutputChunk) => ({
  sequence: chunk.sequence,
  text: Buffer.from(chunk.data).toString(),
  ...(chunk.skippedFrom === undefined ? {} : { skippedFrom: chunk.skippedFrom }),
});

/**
 * A control plane whose output stream hands each connection the next queue the test opened, and
 * the reader of session `ses_1`'s output over it.
 */
const outputOver = Effect.gen(function* () {
  const connections = yield* Queue.unbounded<EventConnection>();
  const plane = yield* scriptedControlPlane((request) =>
    request.path === PATH
      ? Effect.map(Queue.take(connections), (connection) => sseResponse(connection))
      : undefined,
  );
  const open = Effect.gen(function* () {
    const connection = yield* Queue.unbounded<string, Cause.Done>();
    yield* Queue.offer(connections, connection);
    return connection;
  });
  const read = Effect.flatMap(Sessions, (sessions) =>
    sessions.output("ses_1").pipe(Stream.map(shown), Stream.runCollect),
  ).pipe(
    Effect.provide(
      SessionsLayer.layer.pipe(Layer.provide([plane.layer, WebSocketConstructorLayer])),
    ),
  );
  const asked = Effect.map(plane.requests, (all) =>
    all.filter((request) => request.path === PATH).map((request) => request.query["fromSequence"]),
  );
  return { open, read, asked };
});

/** Lets the reader take what was offered before the clock moves. */
const settle = TestClock.withLive(Effect.sleep("20 millis"));

/**
 * Advances the test clock in `step` increments until `asked` has recorded `expected` requests, so
 * a busy runner cannot move the clock past a reconnect sleep before the reader enters it.
 */
const advanceUntilAsked = (
  asked: Effect.Effect<ReadonlyArray<string | undefined>>,
  expected: number,
  step: "1 second" | "6 seconds",
) =>
  Effect.gen(function* () {
    while ((yield* asked).length < expected) {
      yield* settle;
      yield* TestClock.adjust(step);
    }
  });

describe("Sessions.output: output the control plane says is gone", () => {
  it.effect("is named by the chunk after it, and a reconnect asks for nothing it skipped", () =>
    Effect.gen(function* () {
      const plane = yield* outputOver;
      const first = yield* plane.open;
      const reading = yield* Effect.forkChild(plane.read);
      yield* Queue.offerAll(first, [output(0, "a"), skipped(1, 4)]);
      while ((yield* Queue.size(first)) > 0) {
        yield* settle;
      }
      yield* settle;
      // Cut after the skip, before the record that follows it.
      yield* Queue.end(first);
      const second = yield* plane.open;
      yield* Queue.offerAll(second, [output(4, "e"), END]);
      yield* advanceUntilAsked(plane.asked, 2, "1 second");

      expect(yield* Fiber.join(reading)).toEqual([
        { sequence: 0n, text: "a" },
        { sequence: 4n, text: "e", skippedFrom: 1n },
      ]);
      expect(yield* plane.asked).toEqual(["0", "4"]);
    }),
  );

  it.effect("gets a last chunk with no bytes when the session ends right after it", () =>
    Effect.gen(function* () {
      const plane = yield* outputOver;
      const first = yield* plane.open;
      // The run's output budget withheld the last two records, then the session exited.
      yield* Queue.offerAll(first, [output(0, "a"), output(1, "b"), skipped(2, 4), END]);

      expect(yield* plane.read).toEqual([
        { sequence: 0n, text: "a" },
        { sequence: 1n, text: "b" },
        { sequence: 4n, text: "", skippedFrom: 2n },
      ]);
    }),
  );
});

describe("Sessions.output: a stream that sends nothing", () => {
  it.effect("is taken for dead after 45 seconds and reopened from the next sequence", () =>
    Effect.gen(function* () {
      const plane = yield* outputOver;
      const first = yield* plane.open;
      const reading = yield* Effect.forkChild(plane.read);
      yield* Queue.offer(first, output(0, "a"));
      while ((yield* Queue.size(first)) > 0) {
        yield* settle;
      }
      yield* settle;
      // A half-open socket: the body neither ends nor sends anything more.
      yield* TestClock.adjust("44 seconds");
      expect(yield* plane.asked).toEqual(["0"]);
      const second = yield* plane.open;
      yield* Queue.offerAll(second, [output(1, "b"), END]);
      yield* TestClock.adjust("2 seconds");
      yield* advanceUntilAsked(plane.asked, 2, "1 second");

      expect(yield* Fiber.join(reading)).toEqual([
        { sequence: 0n, text: "a" },
        { sequence: 1n, text: "b" },
      ]);
      expect(yield* plane.asked).toEqual(["0", "1"]);
    }),
  );

  it.effect("is kept open for as long as its keep-alive comes", () =>
    Effect.gen(function* () {
      const plane = yield* outputOver;
      const first = yield* plane.open;
      const reading = yield* Effect.forkChild(plane.read);
      for (let minute = 0; minute < 12; minute += 1) {
        yield* Queue.offer(first, PING);
        yield* settle;
        yield* TestClock.adjust("15 seconds");
      }
      yield* Queue.offerAll(first, [output(0, "a"), END]);

      expect(yield* Fiber.join(reading)).toEqual([{ sequence: 0n, text: "a" }]);
      expect(yield* plane.asked).toEqual(["0"]);
    }),
  );
});

describe("Sessions.output: cuts in a row", () => {
  it.effect("ends the stream after ten that each failed at once", () =>
    Effect.gen(function* () {
      const plane = yield* outputOver;
      const reading = yield* Effect.forkChild(Effect.flip(plane.read));
      for (let cut = 0; cut <= 10; cut += 1) {
        yield* Queue.end(yield* plane.open);
        yield* advanceUntilAsked(plane.asked, cut + 1, "6 seconds");
        if (cut < 10) {
          yield* advanceUntilAsked(plane.asked, cut + 2, "6 seconds");
        }
      }

      expect(yield* Fiber.join(reading)).toMatchObject({
        _tag: "SealantTransportError",
        message: "The output stream of session ses_1 was cut 10 times in a row without output.",
      });
    }),
  );

  it.effect("do not count one that stayed open for 30 seconds before it was cut", () =>
    Effect.gen(function* () {
      const plane = yield* outputOver;
      const reading = yield* Effect.forkChild(plane.read);
      // An idle session behind a proxy that closes every stream after 40 seconds, for longer than
      // ten cuts.
      for (let cut = 0; cut < 15; cut += 1) {
        const connection = yield* plane.open;
        yield* settle;
        for (let ping = 0; ping < 3; ping += 1) {
          yield* Queue.offer(connection, PING);
          yield* settle;
          yield* TestClock.adjust("13 seconds");
        }
        yield* Queue.end(connection);
        yield* advanceUntilAsked(plane.asked, cut + 2, "1 second");
      }
      const last = yield* plane.open;
      yield* Queue.offerAll(last, [output(0, "a"), END]);
      yield* settle;

      expect(yield* Fiber.join(reading)).toEqual([{ sequence: 0n, text: "a" }]);
      expect((yield* plane.asked).length).toBe(16);
    }),
  );
});
