/**
 * `SealantEvents` over a scripted `GET /v1/events`: every event type decodes; a cut stream
 * reconnects after a backoff and starts again with `subscribed`; a control plane that does not
 * serve events leaves waits reading on their poll.
 */
import { describe, expect, it } from "@effect/vitest";
import type { ControlPlaneEvent } from "@sealant/api-contracts";
import { Effect, Fiber, Layer, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";

import {
  eventFrame,
  json,
  scriptedControlPlane,
  type ScriptedControlPlane,
} from "../control-plane.fixture.js";
import * as SealantEventsLayer from "./layer.js";
import { SealantEvents } from "./service.js";

const NOW = "2026-11-29T00:00:00.000Z";
const owner = "usr_default";

const events: ReadonlyArray<ControlPlaneEvent> = [
  { type: "workspace.status", workspaceId: "ws_1", ownerUserId: owner, updatedAt: NOW },
  {
    type: "run.status",
    runId: "run_1",
    workspaceId: "ws_1",
    ownerUserId: owner,
    status: "running",
    updatedAt: NOW,
  },
  {
    type: "run.recording",
    runId: "run_1",
    workspaceId: "ws_1",
    ownerUserId: owner,
    updatedAt: NOW,
  },
  {
    type: "session.status",
    sessionId: "ses_1",
    runId: "run_1",
    workspaceId: "ws_1",
    ownerUserId: owner,
    status: "exited",
    exitCode: 0,
    updatedAt: NOW,
  },
  { type: "resync", reason: "listen-lost" },
  // The control plane dropped events this stream fell too far behind to take.
  { type: "resync", reason: "lagged" },
];

const eventsOver = (plane: ScriptedControlPlane) =>
  Effect.provide(SealantEventsLayer.layer.pipe(Layer.provide(plane.layer)));

const collect = (plane: ScriptedControlPlane, count: number) =>
  Effect.flatMap(SealantEvents, (service) =>
    service.stream({ workspaceId: "ws_1" }).pipe(Stream.take(count), Stream.runCollect),
  ).pipe(eventsOver(plane));

describe("SealantEvents.stream", () => {
  it.effect("decodes every event type, and skips one this SDK does not know", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane(() => undefined);
      const connection = yield* plane.openEvents;
      yield* Queue.offerAll(connection, [
        `event: workspace.renamed\nid: 2\ndata: {"type":"workspace.renamed"}\n\n`,
        ...events.map((event, index) => eventFrame(event, index + 3)),
      ]);
      const received = yield* collect(plane, 1 + events.length);
      expect(received).toEqual([{ type: "resync", reason: "subscribed" }, ...events]);
      const [request] = yield* plane.requests;
      expect(request?.query).toEqual({ ownerUserId: owner, workspaceId: "ws_1" });
    }),
  );

  it.effect("reconnects after a cut, after a backoff, and starts again with `subscribed`", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane(() => undefined);
      const first = yield* plane.openEvents;
      const reading = yield* collect(plane, 3).pipe(Effect.forkChild);
      // The body ends with no error: a deploy, a proxy timeout.
      yield* Queue.end(first);
      yield* plane.openEvents.pipe(
        Effect.flatMap((second) => Queue.offer(second, eventFrame(events[0]!, 2))),
      );
      // Nothing reconnects before its backoff (250 ms, scaled by at most 1.2).
      yield* TestClock.withLive(Effect.sleep("20 millis"));
      expect(yield* plane.count("/v1/events")).toBe(1);
      yield* TestClock.adjust("300 millis");
      const received = yield* Fiber.join(reading);
      expect(received).toEqual([
        { type: "resync", reason: "subscribed" },
        { type: "resync", reason: "subscribed" },
        events[0],
      ]);
      expect(yield* plane.count("/v1/events")).toBe(2);
    }),
  );

  it.effect(
    "fails with SealantStreamRefusedError when the control plane does not serve events",
    () =>
      Effect.gen(function* () {
        // Every request answers 404, as from a control plane older than `GET /v1/events`.
        const plane = yield* scriptedControlPlane(() => undefined, { events: false });
        const refused = yield* Effect.flatMap(SealantEvents, (service) =>
          service.stream().pipe(Stream.runDrain),
        ).pipe(eventsOver(plane), Effect.flip);
        expect(refused).toMatchObject({ _tag: "SealantStreamRefusedError", status: 404 });
      }),
  );
});

describe("SealantEvents.watch", () => {
  it.effect("with no push channel, wakes a waiter on its poll", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane(
        (request) =>
          request.path === "/v1/events"
            ? Effect.succeed(
                json({ _tag: "RequestRefusedError", message: "service key only" }, 401),
              )
            : undefined,
        { events: false },
      );
      yield* Effect.gen(function* () {
        const service = yield* SealantEvents;
        const wakeups = yield* service.watch({ runId: "run_1" });
        expect(yield* wakeups.pushed).toBe(false);
        const woken = yield* wakeups.next({ poll: "2 seconds" }).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        expect(woken.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(woken);
      }).pipe(Effect.scoped, eventsOver(plane));
    }),
  );

  it.effect("when the push channel dies of a defect, settles at once and wakes on its poll", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane(
        (request) =>
          request.path === "/v1/events" ? Effect.die(new TypeError("a transport bug")) : undefined,
        { events: false },
      );
      yield* Effect.gen(function* () {
        const service = yield* SealantEvents;
        // Settled by the follower's end, not by the subscribe wait running out.
        const watching = yield* service.watch({ runId: "run_1" }).pipe(Effect.forkChild);
        yield* TestClock.withLive(Effect.sleep("50 millis"));
        const settled = watching.pollUnsafe();
        expect(settled === undefined ? "still waiting" : "settled").toBe("settled");
        const wakeups = yield* Fiber.join(watching);
        expect(yield* wakeups.pushed).toBe(false);
        const woken = yield* wakeups.next({ poll: "2 seconds" }).pipe(Effect.forkChild);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(woken);
      }).pipe(Effect.scoped, eventsOver(plane));
    }),
  );

  it.effect("while changes are pushed, wakes on the next one and not on the poll", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane(() => undefined);
      const connection = yield* plane.openEvents;
      yield* Effect.gen(function* () {
        const service = yield* SealantEvents;
        const wakeups = yield* service.watch({ runId: "run_1" });
        expect(yield* wakeups.pushed).toBe(true);
        const woken = yield* wakeups.next({ poll: "1 second" }).pipe(Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        expect(woken.pollUnsafe()).toBeUndefined();
        yield* Queue.offer(connection, eventFrame(events[1]!, 2));
        yield* Fiber.join(woken);
      }).pipe(Effect.scoped, eventsOver(plane));
    }),
  );
});
