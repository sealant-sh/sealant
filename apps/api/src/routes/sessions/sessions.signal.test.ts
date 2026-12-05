/**
 * Signalling a session over HTTP, and how a closed session's run records its end, against a
 * recording daemon and in-memory rows.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";

import {
  close,
  closing,
  create,
  harness,
  LEADER,
  signal,
  type RecordedExit,
} from "./sessions.fixture.js";

const opened = async (options: { readonly exit?: RecordedExit } = {}) => {
  const h = harness(
    { open: () => Effect.succeed(LEADER), list: () => Effect.succeed([]) },
    options,
  );
  expect(Exit.isSuccess(await create(["bash"], h))).toBe(true);
  return { h, sessionId: h.recorded.row?.id ?? "" };
};

describe("a signal sent to a session over HTTP", () => {
  it("reaches the session, by its daemon session id, as sealantd's wire signal", async () => {
    const { h, sessionId } = await opened();

    expect(Exit.isSuccess(await signal(sessionId, 2, h))).toBe(true);
    expect(Exit.isSuccess(await signal(sessionId, 15, h))).toBe(true);

    // SIGINT is INT (2) on the wire; SIGTERM is TERM (4), and sealantd refuses a 15. Neither goes
    // to the process registry, where the session's leader is not.
    expect(h.recorded.signals).toEqual([
      ["session", LEADER.sessionId, 2],
      ["session", LEADER.sessionId, 4],
    ]);
  });

  it("is refused with a 400 naming the signals it takes, when sealantd cannot deliver it", async () => {
    const { h, sessionId } = await opened();

    const exit = await signal(sessionId, 7, h);

    expect(JSON.stringify(exit)).toContain("SessionBadRequestError");
    expect(JSON.stringify(exit)).toContain("15 (SIGTERM)");
    expect(h.recorded.signals).toEqual([]);
  });
});

describe("a closed session's run", () => {
  it("records the exit code its program exited with", async () => {
    const { h, sessionId } = await opened({ exit: { exitCode: 3 } });

    expect(Exit.isSuccess(await close(sessionId, h))).toBe(true);

    expect(h.recorded.runExits).toEqual([{ exitCode: 3 }]);
  });

  it("records the signal that ended its program, and no exit code", async () => {
    const { h, sessionId } = await opened({ exit: { signal: 1 } });

    expect(Exit.isSuccess(await close(sessionId, h))).toBe(true);

    expect(h.recorded.runExits).toEqual([{ exitSignal: 1 }]);
  });

  it.effect("records no exit code when its exit is never recorded", () =>
    Effect.gen(function* () {
      const { h, sessionId } = yield* Effect.promise(() => opened({ exit: undefined }));

      // The close waits for the exit on the clock; a test clock, moved on, runs the wait out.
      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          yield* Effect.forkChild(Effect.forever(TestClock.adjust("250 millis")));
          return yield* closing(sessionId, h);
        }).pipe(Effect.provide(TestClock.layer())),
      );

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(h.recorded.runExits).toEqual([{ exitUnrecorded: true }]);
      expect(h.recorded.row?.status).toBe("exited");
    }),
  );
});
