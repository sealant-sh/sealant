import { describe, expect, it } from "@effect/vitest";
import type { ControlPlaneEvent } from "@sealant/api-contracts";
import { Cause, Effect, Exit, Logger, Option, Queue, Ref, Scope, Stream } from "effect";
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

describe("a subscriber that falls behind", () => {
  it.effect("hears `lagged` before the first event after the ones its buffer dropped", () =>
    Effect.gen(function* () {
      const bus = yield* ControlPlaneEventBus;
      const control = yield* ControlPlaneEventBusTest;
      // Subscribed, but not read until 1500 events have gone past its 1024-event buffer.
      const events = yield* bus.subscribe;
      for (let n = 0; n < 1500; n += 1) {
        yield* control.publish({ ...runEvent, runId: `run_${String(n)}` });
      }
      const received = yield* events.pipe(Stream.take(4), Stream.runCollect);

      expect(received[0]).toEqual({ type: "resync", reason: "subscribed" });
      expect(received[1]).toEqual({ type: "resync", reason: "lagged" });
      // The oldest it still holds: the first 476 were dropped.
      expect(received[2]).toEqual({ ...runEvent, runId: "run_476" });
      expect(received[3]).toEqual({ ...runEvent, runId: "run_477" });
    }).pipe(Effect.scoped, Effect.provide(layerMemory)),
  );

  it.effect("hears no `lagged` while it keeps up", () =>
    Effect.gen(function* () {
      const bus = yield* ControlPlaneEventBus;
      const control = yield* ControlPlaneEventBusTest;
      const events = yield* bus.subscribe;
      for (let n = 0; n < 1000; n += 1) {
        yield* control.publish({ ...runEvent, runId: `run_${String(n)}` });
      }
      const received = yield* events.pipe(Stream.take(1001), Stream.runCollect);

      expect(received.filter((event) => event.type === "resync")).toEqual([
        { type: "resync", reason: "subscribed" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerMemory)),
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

describe("ControlPlaneEventBus shutting down", () => {
  /** Warnings and errors logged while `self` runs. */
  const loggedWarnings = Effect.gen(function* () {
    const warnings = yield* Ref.make<readonly string[]>([]);
    const recorder = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn" || logLevel === "Error") {
        Effect.runSync(Ref.update(warnings, (all) => [...all, String(message)]));
      }
    });
    return { warnings: Ref.get(warnings), layer: Logger.layer([recorder]) };
  });

  it.effect("says nothing when the pool closes the listen's connection on shutdown", () =>
    Effect.gen(function* () {
      const logged = yield* loggedWarnings;
      const connections = yield* Queue.unbounded<Connection>();
      const open = Effect.flatMap(Queue.take(connections), (connection) =>
        connection.kind === "refused"
          ? Effect.fail("connection refused")
          : Effect.succeed(Stream.fromQueue(connection.payloads)),
      );
      const bus = yield* makeWith(open).pipe(Effect.provide(logged.layer));
      const events = yield* subscriber(Stream.unwrap(bus.subscribe));
      expect(yield* events.next).toEqual({ type: "resync", reason: "subscribed" });
      const first = yield* listening();
      yield* Queue.offer(connections, first);
      expect(yield* events.next).toEqual({ type: "resync", reason: "listen-resumed" });

      // What `@effect/sql-pg` does to a listen's queue when the pool closes its connection.
      yield* Queue.failCause(first.payloads, Cause.interrupt());
      yield* TestClock.adjust("5 seconds");
      yield* Queue.offer(connections, yield* listening());
      yield* TestClock.adjust("5 seconds");

      expect(yield* logged.warnings).toEqual([]);
      // No `listen-lost`, and no listen again: the next thing heard is nothing at all.
      expect(yield* events.next.pipe(Effect.timeoutOption("1 second"), TestClock.withLive)).toEqual(
        Option.none(),
      );
    }),
  );

  it.effect("says nothing when its scope closes", () =>
    Effect.gen(function* () {
      const logged = yield* loggedWarnings;
      const confirmed = yield* listening();
      const scope = yield* Scope.make();
      yield* makeWith(Effect.succeed(Stream.fromQueue(confirmed.payloads))).pipe(
        Scope.provide(scope),
        Effect.provide(logged.layer),
      );
      yield* Effect.yieldNow;
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("5 seconds");

      expect(yield* logged.warnings).toEqual([]);
    }),
  );
});
