/**
 * A queue consumer's release waits for the delivery in hand, but not forever: a handler stuck past
 * the drain bound no longer holds the worker's shutdown until it is killed.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";

import { CONSUMER_DRAIN_BOUND, releaseConsumer, type StartableBoss, startOrStop } from "./layer.js";
import { JobQueueStartError } from "./service.js";

describe("a queue consumer's release", () => {
  it.effect("waits for the delivery in hand to finish", () =>
    Effect.gen(function* () {
      const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
      const release = yield* Effect.forkChild(releaseConsumer("test-queue", () => finished));
      yield* TestClock.adjust("10 seconds");
      expect(release.pollUnsafe()).toBeUndefined();
      finish();
      yield* Fiber.join(release);
    }),
  );

  it.effect("stops waiting once the drain bound passes with the handler still stuck", () =>
    Effect.gen(function* () {
      const release = yield* Effect.forkChild(
        releaseConsumer("test-queue", () => new Promise<void>(() => {})),
      );
      yield* TestClock.adjust(CONSUMER_DRAIN_BOUND);
      yield* Fiber.join(release);
    }),
  );
});

/** A pg-boss stand-in whose start and stop answer as told, recording each stop it is asked for. */
const fakeBoss = (answers: {
  readonly start: () => Promise<unknown>;
  readonly stop?: () => Promise<void>;
}) => {
  const stops: Array<{ readonly graceful: boolean; readonly close: boolean }> = [];
  const boss: StartableBoss = {
    start: answers.start,
    stop: (options) => {
      stops.push(options);
      return answers.stop?.() ?? Promise.resolve();
    },
  };
  return { boss, stops };
};

describe("a job queue's start", () => {
  it.effect("stops a pg-boss whose start failed part-way, then returns the start's error", () =>
    Effect.gen(function* () {
      const refused = new Error("connection refused");
      const { boss, stops } = fakeBoss({ start: () => Promise.reject(refused) });
      const exit = yield* Effect.exit(startOrStop(boss));
      expect(exit).toStrictEqual(Exit.fail(new JobQueueStartError({ cause: refused })));
      expect(stops).toStrictEqual([{ graceful: false, close: true }]);
    }),
  );

  it.effect("keeps the start's error when the stop after it fails too, and logs the stop", () =>
    Effect.gen(function* () {
      const refused = new Error("connection refused");
      const logged: Array<unknown> = [];
      const { boss, stops } = fakeBoss({
        start: () => Promise.reject(refused),
        stop: () => Promise.reject(new Error("pool already gone")),
      });
      const exit = yield* Effect.exit(startOrStop(boss)).pipe(
        Effect.provide(Logger.layer([Logger.make(({ message }) => logged.push(message))])),
      );
      expect(exit).toStrictEqual(Exit.fail(new JobQueueStartError({ cause: refused })));
      expect(stops).toHaveLength(1);
      expect(logged).toContainEqual(["A job queue that failed to start did not stop cleanly"]);
    }),
  );

  it.effect("leaves a pg-boss that started running", () =>
    Effect.gen(function* () {
      const { boss, stops } = fakeBoss({ start: () => Promise.resolve() });
      expect(yield* startOrStop(boss)).toBe(boss);
      expect(stops).toStrictEqual([]);
    }),
  );
});
