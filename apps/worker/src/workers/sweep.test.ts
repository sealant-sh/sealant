import { describe, expect, it } from "@effect/vitest";
import { quietIdlePasses } from "@sealant/observability";
import { Effect, Fiber, Ref, Tracer } from "effect";
import { TestClock } from "effect/testing";

import { sweep } from "./sweep.js";

describe("sweep", () => {
  it.effect("logs a failed pass, runs the next on time, and never overlaps a slow pass", () =>
    Effect.gen(function* () {
      const started = yield* Ref.make(0);
      const running = yield* Ref.make(0);
      const mostAtOnce = yield* Ref.make(0);

      // Each pass takes 30 s, three times the interval; the first fails.
      const pass = Effect.gen(function* () {
        const run = yield* Ref.updateAndGet(started, (n) => n + 1);
        const now = yield* Ref.updateAndGet(running, (n) => n + 1);
        yield* Ref.update(mostAtOnce, (most) => Math.max(most, now));
        yield* Effect.sleep("30 seconds");
        yield* Ref.update(running, (n) => n - 1);
        if (run === 1) return yield* Effect.fail("the database blinked");
      });

      const fiber = yield* Effect.forkChild(
        Effect.scoped(Effect.andThen(sweep("test", { every: "10 seconds" }, pass), Effect.never)),
      );
      yield* TestClock.adjust("0 millis");
      expect(yield* Ref.get(started)).toBe(1);

      // The failed first pass ends at 30 s; the next starts 10 s after it, at 40 s, not at 10 or 20.
      yield* TestClock.adjust("39 seconds");
      expect(yield* Ref.get(started)).toBe(1);
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(started)).toBe(2);
      yield* TestClock.adjust("40 seconds");
      expect(yield* Ref.get(started)).toBe(3);
      expect(yield* Ref.get(mostAtOnce)).toBe(1);

      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("waits for its first pass when asked to", () =>
    Effect.gen(function* () {
      const started = yield* Ref.make(0);
      const fiber = yield* Effect.forkChild(
        Effect.scoped(
          Effect.andThen(
            sweep(
              "test",
              { every: "1 hour", firstAfter: "1 minute" },
              Ref.update(started, (n) => n + 1),
            ),
            Effect.never,
          ),
        ),
      );
      yield* TestClock.adjust("59 seconds");
      expect(yield* Ref.get(started)).toBe(0);
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(started)).toBe(1);
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("drops idle passes and keeps busy or failed passes under quietIdlePasses", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const recording = Tracer.make({
        span: (options) => {
          const span = Tracer.nativeTracer.span(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            sent.push(options.name);
            end(endTime, exit);
          };
          return span;
        },
      });
      const runs = yield* Ref.make(0);
      const pass = Effect.gen(function* () {
        const n = yield* Ref.updateAndGet(runs, (count) => count + 1);
        if (n === 1) {
          yield* Effect.annotateCurrentSpan("db.query.text", "select 1").pipe(
            Effect.withSpan("postgres", { kind: "client" }),
          );
        } else if (n === 2) {
          yield* Effect.annotateCurrentSpan("db.query.text", "update runs set status = $1").pipe(
            Effect.withSpan("postgres", { kind: "client" }),
          );
        } else {
          return yield* Effect.fail("sweep failed");
        }
      }).pipe(Effect.withSpan("sealant.run.reap_stranded"));

      const fiber = yield* Effect.forkChild(
        Effect.scoped(
          Effect.andThen(sweep("test", { every: "10 seconds" }, pass), Effect.never),
        ).pipe(Effect.withTracer(quietIdlePasses(recording))),
      );
      yield* TestClock.adjust("0 millis");
      expect(sent).toEqual([]);
      yield* TestClock.adjust("10 seconds");
      expect(sent).toEqual(["postgres", "sealant.run.reap_stranded"]);
      yield* TestClock.adjust("10 seconds");
      expect(sent).toEqual(["postgres", "sealant.run.reap_stranded", "sealant.run.reap_stranded"]);
      yield* Fiber.interrupt(fiber);
    }),
  );
});
