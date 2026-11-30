import { Cause, Effect, Exit, Fiber, Logger } from "effect";
import { describe, expect, it } from "vitest";

import { fallingBackTo, swallowingFailure } from "./errors.js";

/** Runs `effect` and collects what it logged, as `level message`. */
const runLogged = async <A>(effect: Effect.Effect<A>) => {
  const lines: string[] = [];
  const logger = Logger.make((options) => {
    lines.push(`${options.logLevel} ${String(options.message)}`);
  });
  const exit = await Effect.runPromiseExit(effect.pipe(Effect.provide(Logger.layer([logger]))));
  return { exit, lines };
};

describe("fallingBackTo", () => {
  it("answers the fallback for a typed failure, quietly", async () => {
    const { exit, lines } = await runLogged(
      Effect.fail("unreachable").pipe(fallingBackTo("Reading it", "unknown")),
    );
    expect(exit).toEqual(Exit.succeed("unknown"));
    expect(lines).toEqual([]);
  });

  it("lets a defect through, logged at error, instead of answering the fallback", async () => {
    const { exit, lines } = await runLogged(
      Effect.die(new TypeError("a bug")).pipe(fallingBackTo("Reading it", "unknown")),
    );
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(lines).toEqual(["Error Reading it failed with a defect."]);
  });

  it("never recovers from an interruption it is handed", async () => {
    // An interrupt-only cause from elsewhere (a joined fiber that was interrupted).
    const { exit } = await runLogged(
      Effect.gen(function* () {
        const child = yield* Effect.forkChild(Effect.never);
        yield* Fiber.interrupt(child);
        return yield* Fiber.join(child);
      }).pipe(fallingBackTo("Reading it", "unknown")),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  });
});

describe("swallowingFailure", () => {
  it("carries on past a typed failure, logged at warning", async () => {
    const { exit, lines } = await runLogged(
      Effect.fail("unreachable").pipe(swallowingFailure("Workspace stop", "status update")),
    );
    expect(exit).toEqual(Exit.void);
    expect(lines).toEqual(["Warn Workspace stop status update failed; continuing."]);
  });

  it("carries on past a defect, logged at error", async () => {
    const { exit, lines } = await runLogged(
      Effect.die(new TypeError("a bug")).pipe(swallowingFailure("Workspace stop", "status update")),
    );
    expect(exit).toEqual(Exit.void);
    expect(lines).toEqual(["Error Workspace stop status update failed; continuing."]);
  });

  it("never swallows an interruption it is handed", async () => {
    const { exit, lines } = await runLogged(
      Effect.gen(function* () {
        const child = yield* Effect.forkChild(Effect.never);
        yield* Fiber.interrupt(child);
        return yield* Fiber.join(child);
      }).pipe(swallowingFailure("Workspace stop", "status update")),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(lines).toEqual([]);
  });
});

describe("Effect.catchCause and the fiber's own interruption (effect 4.0.5)", () => {
  // The audit of every production `catchCause` rests on this: a handler never runs for the
  // interruption of the fiber it runs on, while it waits or while the handler itself runs, so
  // a handler that only logs cannot turn a worker's shutdown into a carried-on sweep.
  it("does not run the handler when the fiber is interrupted, nor finish one it started", async () => {
    const handled: string[] = [];
    const waiting = Effect.runFork(
      Effect.never.pipe(Effect.catchCause(() => Effect.sync(() => handled.push("waiting")))),
    );
    const handling = Effect.runFork(
      Effect.fail("boom").pipe(
        Effect.catchCause(() =>
          Effect.sync(() => handled.push("handling")).pipe(Effect.andThen(Effect.never)),
        ),
      ),
    );
    await Effect.runPromise(Effect.yieldNow);
    const exits = await Effect.runPromise(
      Effect.forEach([waiting, handling], (fiber) =>
        Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))),
      ),
    );
    for (const exit of exits) {
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
    expect(handled).toEqual(["handling"]);
  });
});
