/**
 * `countedEvents` over a source that behaves as `SealantClient.events()` does: an event already
 * received is handed over in a settled promise, and a `next()` with none waiting gets a promise
 * that settles when one arrives. `readThrough` must not answer before every event received ahead
 * of it has been yielded: the ingester acknowledges spooled events on that answer.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";

import { countedEvents } from "./counted-events.js";

/** A client's event queue: `receive` is the daemon sending one. */
const fakeClient = () => {
  const queued: string[] = [];
  const waiters: Array<(result: IteratorResult<string>) => void> = [];
  return {
    receive: (event: string) => {
      const waiter = waiters.shift();
      if (waiter === undefined) queued.push(event);
      else waiter({ value: event, done: false });
    },
    events: (): AsyncIterator<string> => ({
      next: () => {
        const event = queued.shift();
        return event === undefined
          ? new Promise((resolve) => waiters.push(resolve))
          : Promise.resolve({ value: event, done: false });
      },
    }),
  };
};

/** Lets every settled promise's reactions run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("countedEvents", () => {
  it.effect("answers only once the events received before it are yielded, with how many", () =>
    Effect.gen(function* () {
      const client = fakeClient();
      const { events, readThrough } = countedEvents(client);
      client.receive("a");
      client.receive("b");
      client.receive("c");
      const answer = Effect.runFork(readThrough);
      const iterator = events[Symbol.asyncIterator]();

      expect((yield* Effect.promise(() => iterator.next())).value).toBe("a");
      expect((yield* Effect.promise(() => iterator.next())).value).toBe("b");
      yield* Effect.promise(() => settle());
      // "c" is still waiting to be read: answering now would count it as handled.
      expect(answer.pollUnsafe()).toBeUndefined();

      expect((yield* Effect.promise(() => iterator.next())).value).toBe("c");
      const pending = iterator.next();
      yield* Effect.promise(() => settle());
      expect(yield* Fiber.join(answer)).toBe(3n);

      client.receive("d");
      expect((yield* Effect.promise(() => pending)).value).toBe("d");
    }),
  );

  it.effect("answers at once while the reader is waiting for an event", () =>
    Effect.gen(function* () {
      const client = fakeClient();
      const { events, readThrough } = countedEvents(client);
      const iterator = events[Symbol.asyncIterator]();
      client.receive("a");
      expect((yield* Effect.promise(() => iterator.next())).value).toBe("a");
      void iterator.next();
      yield* Effect.promise(() => settle());

      const answer = Effect.runFork(readThrough);
      yield* Effect.promise(() => settle());
      expect(answer.pollUnsafe()).toEqual(Exit.succeed(1n));
    }),
  );
});
