/**
 * A queue consumer's release waits for the delivery in hand, but not forever: a handler stuck past
 * the drain bound no longer holds the worker's shutdown until it is killed.
 */
import { Effect, Exit, Fiber, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";

import { CONSUMER_DRAIN_BOUND, consumeScoped, JobQueue } from "./layer.js";
import type { JobQueueSingleton } from "./singleton.js";

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- consumeScoped only requires the queue to be running; it calls nothing on it.
const RunningQueue = Layer.succeed(JobQueue, {} as JobQueueSingleton);

/** Releases a scope holding one consumer whose cancel resolves when `cancel` does. */
const releasing = (cancel: () => Promise<void>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* consumeScoped("test-queue", async () => ({ cancel })).pipe(Scope.provide(scope));
    return yield* Effect.forkChild(Scope.close(scope, Exit.void));
  });

/** Runs a test on the test clock, with the queue running. */
const run = <E>(test: Effect.Effect<void, E, JobQueue>) =>
  Effect.runPromise(test.pipe(Effect.provide(Layer.merge(RunningQueue, TestClock.layer()))));

describe("a queue consumer's release", () => {
  it("waits for the delivery in hand to finish", () =>
    run(
      Effect.gen(function* () {
        let finish: () => void = () => {};
        const finished = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const release = yield* releasing(() => finished);
        yield* TestClock.adjust("10 seconds");
        expect(release.pollUnsafe()).toBeUndefined();
        finish();
        yield* Fiber.join(release);
      }),
    ));

  it("stops waiting once the drain bound passes with the handler still stuck", () =>
    run(
      Effect.gen(function* () {
        const release = yield* releasing(() => new Promise<void>(() => {}));
        yield* TestClock.adjust(CONSUMER_DRAIN_BOUND);
        yield* Fiber.join(release);
      }),
    ));
});
