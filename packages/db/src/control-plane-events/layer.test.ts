import { describe, expect, it } from "@effect/vitest";
import type { ControlPlaneEvent } from "@sealant/api-contracts";
import { type Cause, Effect, Exit, Queue, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";

import { layerMemory, makeWith } from "./layer.js";
import {
  ControlPlaneEventBus,
  ControlPlaneEventBusTest,
  type ControlPlaneBusEvent,
} from "./service.js";

const runEvent: ControlPlaneEvent = {
  type: "run.status",
  runId: "run_1",
  workspaceId: "ws_1",
  ownerUserId: "user_1",
  status: "running",
  updatedAt: "2026-11-29T00:00:00.000Z",
};

/** Forks a subscriber into the test's scope; `next` answers its events one at a time. */
const subscriber = (stream: Stream.Stream<ControlPlaneBusEvent>) =>
  Effect.gen(function* () {
    const received = yield* Queue.unbounded<ControlPlaneBusEvent>();
    yield* stream.pipe(
      Stream.runForEach((event) => Queue.offer(received, event)),
      Effect.forkScoped,
    );
    return { next: Queue.take(received) };
  });

/** One LISTEN connection the test drives: a refused LISTEN, or one that hands out `payloads`. */
type Connection =
  | { readonly kind: "refused" }
  | { readonly kind: "listening"; readonly payloads: Queue.Queue<string, string | Cause.Done> };

/** A connection whose LISTEN is confirmed; the test offers, fails or ends its payloads. */
const listening = () =>
  Effect.map(Queue.unbounded<string, string | Cause.Done>(), (payloads) => ({
    kind: "listening" as const,
    payloads,
  }));

describe("ControlPlaneEventBus memory", () => {
  it.effect("starts every subscription with `subscribed`, then sends what is published", () =>
    Effect.gen(function* () {
      const bus = yield* ControlPlaneEventBus;
      const control = yield* ControlPlaneEventBusTest;
      const scope = yield* Scope.make();
      const events = yield* subscriber(Stream.unwrap(bus.subscribe)).pipe(Scope.provide(scope));

      expect(yield* events.next).toEqual({ type: "resync", reason: "subscribed" });
      yield* Effect.yieldNow;
      expect(yield* control.subscribers).toBe(1);
      yield* control.publish(runEvent);
      expect(yield* events.next).toEqual(runEvent);

      yield* Scope.close(scope, Exit.void);
      expect(yield* control.subscribers).toBe(0);
    }).pipe(Effect.provide(layerMemory)),
  );
});

describe("ControlPlaneEventBus over a LISTEN", () => {
  it.effect("says `resync` around a lost listen, backs off a refused one, and listens again", () =>
    Effect.gen(function* () {
      const connections = yield* Queue.unbounded<Connection>();
      const open = Effect.flatMap(Queue.take(connections), (connection) =>
        connection.kind === "refused"
          ? Effect.fail("connection refused")
          : Effect.succeed(Stream.fromQueue(connection.payloads)),
      );
      const bus = yield* makeWith(open);
      const events = yield* subscriber(Stream.unwrap(bus.subscribe));
      expect(yield* events.next).toEqual({ type: "resync", reason: "subscribed" });

      const first = yield* listening();
      yield* Queue.offer(connections, first);
      expect(yield* events.next).toEqual({ type: "resync", reason: "listen-resumed" });

      // A payload this version does not know is dropped; the ones after it still arrive.
      yield* Queue.offer(first.payloads, JSON.stringify({ type: "workspace.renamed" }));
      yield* Queue.offer(first.payloads, JSON.stringify(runEvent));
      expect(yield* events.next).toEqual(runEvent);

      yield* Queue.fail(first.payloads, "connection reset");
      expect(yield* events.next).toEqual({ type: "resync", reason: "listen-lost" });

      // The database is still down at the next attempt: nothing is sent, and it tries again.
      const second = yield* listening();
      yield* Queue.offerAll(connections, [{ kind: "refused" }, second]);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      expect(yield* events.next).toEqual({ type: "resync", reason: "listen-resumed" });

      yield* Queue.offer(second.payloads, JSON.stringify(runEvent));
      expect(yield* events.next).toEqual(runEvent);

      // A listen that ends rather than fails is lost too.
      yield* Queue.end(second.payloads);
      expect(yield* events.next).toEqual({ type: "resync", reason: "listen-lost" });
    }),
  );
});
