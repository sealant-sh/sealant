/**
 * A queue consumer's release waits for the delivery in hand, but not forever: a handler stuck past
 * the drain bound no longer holds the worker's shutdown until it is killed.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";

import { CONSUMER_DRAIN_BOUND, consumeScoped } from "./layer.js";
import { JobQueue } from "./service.js";
import type { JobQueueSingleton } from "./singleton.js";

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- consumeScoped only requires the queue to be running; it calls nothing on it.
const RunningQueue = Layer.succeed(JobQueue, {} as JobQueueSingleton);

/** Releases a scope holding one consumer whose cancel resolves when `cancel` does. */
const releasing = (cancel: () => Promise<void>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* consumeScoped("test-queue", Effect.succeed({ cancel })).pipe(Scope.provide(scope));
    return yield* Effect.forkChild(Scope.close(scope, Exit.void));
  });

/** Runs a test with the queue running (`it.effect` puts it on the test clock). */
const run = <E>(test: Effect.Effect<void, E, JobQueue>) => test.pipe(Effect.provide(RunningQueue));

describe("a queue consumer's release", () => {
  it.effect("waits for the delivery in hand to finish", () =>
    run(
      Effect.gen(function* () {
        const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
        const release = yield* releasing(() => finished);
        yield* TestClock.adjust("10 seconds");
        expect(release.pollUnsafe()).toBeUndefined();
        finish();
        yield* Fiber.join(release);
      }),
    ),
  );

  it.effect("stops waiting once the drain bound passes with the handler still stuck", () =>
    run(
      Effect.gen(function* () {
        const release = yield* releasing(() => new Promise<void>(() => {}));
        yield* TestClock.adjust(CONSUMER_DRAIN_BOUND);
        yield* Fiber.join(release);
      }),
    ),
  );
});
