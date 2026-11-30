import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Fiber, Logger } from "effect";

import { logFailure } from "./forked.js";

const CANARY = "canary-7d2f-forked-secret";

interface Line {
  readonly level: string;
  readonly message: string;
  readonly cause: string;
}

/** Runs `effect` forked and never joined, as a background loop is, and collects what it logged. */
const forkAndCollect = <A, E>(effect: Effect.Effect<A, E>, settle: "await" | "interrupt") =>
  Effect.gen(function* () {
    const lines: Line[] = [];
    const logger = Logger.make((options) => {
      const message = Array.isArray(options.message) ? options.message[0] : options.message;
      lines.push({
        level: options.logLevel,
        message: String(message),
        cause: Cause.pretty(options.cause),
      });
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkScoped(effect.pipe(logFailure("the loop stopped")));
        if (settle === "interrupt") {
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber);
        } else {
          yield* Fiber.await(fiber);
        }
      }),
    ).pipe(Effect.provide(Logger.layer([logger])));
    return lines;
  });

describe("logFailure", () => {
  it.effect("logs a forked fiber's defect at error, with credentials redacted", () =>
    Effect.gen(function* () {
      const lines = yield* forkAndCollect(Effect.die({ token: CANARY }), "await");
      expect(lines.map(({ level, message }) => `${level} ${message}`)).toEqual([
        "Error the loop stopped",
      ]);
      expect(lines[0]?.cause).not.toContain(CANARY);
    }),
  );

  it.effect("logs a forked fiber's typed failure at error", () =>
    Effect.gen(function* () {
      const lines = yield* forkAndCollect(Effect.fail("the database went away"), "await");
      expect(lines.map(({ level, message }) => `${level} ${message}`)).toEqual([
        "Error the loop stopped",
      ]);
      expect(lines[0]?.cause).toContain("the database went away");
    }),
  );

  it.effect("stays quiet when the fiber is interrupted", () =>
    Effect.gen(function* () {
      const lines = yield* forkAndCollect(Effect.never, "interrupt");
      expect(lines).toEqual([]);
    }),
  );
});
