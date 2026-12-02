/**
 * One stalled capture stop gives up its lifecycle slot at the bound, interrupted as a worker that
 * died mid-stop would be, and a stop that finishes in time answers its outcome.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";

import { boundLifecycleStop, LIFECYCLE_STOP_BOUND } from "./lifecycle-stop.js";

describe("a bounded lifecycle stop", () => {
  it.effect("gives up a stop still waiting at the bound, ending it", () =>
    Effect.gen(function* () {
      let ended = false;
      const stalled = Effect.never.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            ended = true;
          }),
        ),
      );
      const stop = yield* Effect.forkChild(boundLifecycleStop(stalled));
      yield* TestClock.adjust("13 minutes");
      expect(stop.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust(LIFECYCLE_STOP_BOUND);
      expect(yield* Fiber.join(stop)).toEqual(Option.none());
      expect(ended).toBe(true);
    }),
  );

  it.effect("answers a stop that finishes in time", () =>
    Effect.gen(function* () {
      const stop = yield* Effect.forkChild(
        boundLifecycleStop(Effect.succeed("stopped").pipe(Effect.delay("9 minutes"))),
      );
      yield* TestClock.adjust("9 minutes");
      expect(yield* Fiber.join(stop)).toEqual(Option.some("stopped"));
    }),
  );
});
