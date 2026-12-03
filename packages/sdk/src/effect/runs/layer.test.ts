/**
 * `Runs.wait` over a scripted control plane: it reads the run once, then again when its
 * `run.status` event says it changed, never on a timer while events are pushed; a bound the
 * caller set fails it with `SealantWaitTimeoutError`. `Runs.stream` of a finished run delivers its
 * whole record, however many pages it takes.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Queue, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";

import {
  eventFrame,
  json,
  runWire,
  scriptedControlPlane,
  type ScriptedControlPlane,
} from "../control-plane.fixture.js";
import * as RunsLayer from "./layer.js";
import { Runs } from "./service.js";

const runsOver = (plane: ScriptedControlPlane) =>
  Effect.provide(RunsLayer.layer.pipe(Layer.provide(plane.layer)));

const eventually = (check: Effect.Effect<boolean>, attempts = 2_000): Effect.Effect<void> =>
  Effect.flatMap(check, (ok) => {
    if (ok) return Effect.void;
    if (attempts === 0) return Effect.die(new Error("condition never held"));
    return Effect.andThen(
      TestClock.withLive(Effect.sleep("1 millis")),
      eventually(check, attempts - 1),
    );
  });

const runRoute = (status: Ref.Ref<string>) => (request: { path: string }) =>
  request.path === "/v1/runs/run_1"
    ? Effect.map(Ref.get(status), (current) => json(runWire(current, { exitCode: 0 })))
    : undefined;

describe("Runs.wait", () => {
  it.effect("wakes on the run's status event and answers with the settled run", () =>
    Effect.gen(function* () {
      const status = yield* Ref.make("running");
      const plane = yield* scriptedControlPlane(runRoute(status));
      const events = yield* plane.openEvents;
      const waiting = yield* Effect.flatMap(Runs, (runs) => runs.wait("run_1")).pipe(
        runsOver(plane),
        Effect.forkChild,
      );
      const reads = plane.count("/v1/runs/run_1");
      yield* eventually(Effect.map(reads, (n) => n === 1));
      yield* TestClock.adjust("20 seconds");
      expect(yield* reads).toBe(1);

      yield* Ref.set(status, "completed");
      yield* Queue.offer(
        events,
        eventFrame({
          type: "run.status",
          runId: "run_1",
          workspaceId: "ws_1",
          ownerUserId: "usr_default",
          status: "completed",
          updatedAt: "2026-11-29T00:00:00.000Z",
        }),
      );
      const run = yield* Fiber.join(waiting);
      expect(run).toMatchObject({ runId: "run_1", status: "completed" });
      expect(yield* reads).toBe(2);
      const subscription = (yield* plane.requests).find((r) => r.path === "/v1/events");
      expect(subscription?.query).toMatchObject({ runId: "run_1" });
    }),
  );

  it.effect("fails with SealantWaitTimeoutError once the caller's bound passes", () =>
    Effect.gen(function* () {
      const status = yield* Ref.make("running");
      const plane = yield* scriptedControlPlane(runRoute(status));
      yield* plane.openEvents;
      const waiting = yield* Effect.flatMap(Runs, (runs) =>
        runs.wait("run_1", { timeout: "1 minute" }),
      ).pipe(runsOver(plane), Effect.flip, Effect.forkChild);
      yield* eventually(Effect.map(plane.count("/v1/runs/run_1"), (n) => n === 1));
      yield* TestClock.adjust("61 seconds");
      const error = yield* Fiber.join(waiting);
      expect(error).toMatchObject({
        _tag: "SealantWaitTimeoutError",
        code: "run_wait_timeout",
        timeoutMs: 60_000,
      });
    }),
  );
});

/** A timeline entry at `sequence`, as the control plane writes it. */
const entryWire = (sequence: number) => ({
  eventId: `e${String(sequence)}`,
  sequence: String(sequence),
  kind: "ioChunk",
  occurredAt: "2026-11-29T00:00:00.000Z",
  summary: "ioChunk",
  ref: { stream: 1, byteCount: "1" },
  captureMethod: 2,
  confidence: 1,
});

describe("Runs.stream", () => {
  it.effect("delivers every entry of a finished run, over as many pages as it takes", () =>
    Effect.gen(function* () {
      // The control plane's default page: 500 entries from `fromSequence`.
      const written = Array.from({ length: 1_250 }, (_, index) => entryWire(index));
      const plane = yield* scriptedControlPlane((request) => {
        if (request.path === "/v1/runs/run_1") return Effect.succeed(json(runWire("completed")));
        if (request.path !== "/v1/runs/run_1/timeline") return undefined;
        const from = Number(request.query["fromSequence"] ?? "0");
        return Effect.succeed(json({ items: written.slice(from, from + 500) }));
      });
      yield* plane.openEvents;

      const sequences = yield* Effect.flatMap(Runs, (runs) =>
        runs.stream("run_1").pipe(
          Stream.map((entry) => Number(entry.sequence)),
          Stream.runCollect,
        ),
      ).pipe(runsOver(plane));

      expect(sequences).toEqual(written.map((_, index) => index));
    }),
  );
});
