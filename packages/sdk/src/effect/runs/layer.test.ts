/**
 * `Runs.wait` over a scripted control plane: it reads the run once, then again when its
 * `run.status` event says it changed, never on a timer while events are pushed; a bound the
 * caller set fails it with `SealantWaitTimeoutError`.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Queue, Ref } from "effect";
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
