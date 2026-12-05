/**
 * A queue consumer's release waits for the delivery in hand, but not forever: a handler stuck past
 * the drain bound no longer holds the worker's shutdown until it is killed.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { CONSUMER_DRAIN_BOUND, releaseConsumer } from "./layer.js";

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
