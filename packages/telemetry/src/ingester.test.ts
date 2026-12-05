/**
 * The ingester against a fake daemon, sink and resolver: spooled events a daemon keeps until they
 * are acknowledged are acknowledged only once stored; on a daemon that keeps live events too, each
 * committed batch acknowledges this runtime's highest stored sequence and a batch never committed
 * acknowledges nothing, while an older daemon is never asked; a live event that arrives before the
 * spooled events it follows leaves no gap once they are in, while events the replay never brings
 * still do; a recording ends cleanly only on this run of sealantd's own STOPPED, never on one
 * replayed from an earlier run's spool; and a run lookup the database could not answer is asked
 * again for the next batch instead of being remembered as "no run".
 */
import { create } from "@bufbuild/protobuf";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { describe, expect, it } from "@effect/vitest";
import { fakeService } from "@sealant/db/testing/fake-service";
import {
  CapabilitiesSchema,
  EventEnvelopeSchema,
  HealthReportSchema,
  RuntimeState,
  type EventEnvelope,
} from "@sealant/runtime-protocol";
import {
  LIVE_ACK_CAPABILITY,
  type SealantRuntimeService,
  type SealantSession,
  SPOOL_ACK_CAPABILITY,
} from "@sealant/workspaces";
import { type Cause, Deferred, Effect, Exit, Fiber, Queue, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";

import {
  ExecutionRunLookupError,
  type ExecutionRunResolverService,
} from "./attribution/service.js";
import { TelemetrySinkUnexpectedError } from "./errors.js";
import * as TelemetryIngesterLayer from "./ingester/layer.js";
import type { TelemetrySinkService } from "./sink/service.js";
import type { LossSpanInput, NormalizedEvent } from "./types.js";

const RUNTIME_ID = "rt_ingester";
const RUN_ID = "run_default";
const SIBLING_RUN_ID = "run_sibling";
const TARGET = { kind: "docker-exec" as const, containerId: "unused", socketPath: "unused" };

const event = (
  sequence: bigint,
  init: MessageInitShape<typeof EventEnvelopeSchema> = {},
): EventEnvelope =>
  create(EventEnvelopeSchema, {
    schemaVersion: 1,
    eventId: `evt_${sequence.toString()}`,
    runtimeId: RUNTIME_ID,
    sequence,
    observedAt: sequence,
    monotonicTimestamp: sequence,
    payload: { case: "runtimeHeartbeat", value: { state: 2 } },
    ...init,
  });

/** What the fake world saw, in order: each batch the sink stored, and each acknowledgement. */
type Seen =
  | { readonly kind: "stored"; readonly events: readonly NormalizedEvent[] }
  | { readonly kind: "claim"; readonly liveAck: boolean }
  | { readonly kind: "ack" }
  | { readonly kind: "live-ack"; readonly through: bigint }
  | { readonly kind: "loss"; readonly span: LossSpanInput };

const world = (options: {
  readonly events: Stream.Stream<EventEnvelope>;
  readonly supports: readonly string[];
  readonly claimed?: number;
  /** Every event the fake daemon sent before the claim answered. */
  readonly readThrough?: bigint;
  /** The highest sequence already stored for the runtime. */
  readonly resume?: bigint;
  readonly sinkFails?: boolean;
  readonly resolver?: ExecutionRunResolverService;
}) =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<readonly Seen[]>([]);
    // How each epoch the ingester opened was closed.
    const closes = yield* Ref.make<
      ReadonlyArray<{ readonly reason: string; readonly suspicious: boolean }>
    >([]);
    const acked = yield* Deferred.make<void>();
    const record = (entry: Seen) => Ref.update(seen, (all) => [...all, entry]);
    const session = fakeService<SealantSession>({
      health: Effect.succeed(create(HealthReportSchema, { runtimeId: RUNTIME_ID, state: 2 })),
      capabilities: Effect.succeed(
        create(CapabilitiesSchema, { runtimeId: RUNTIME_ID, supports: [...options.supports] }),
      ),
      events: options.events,
      claimSpooledEvents: (claim) =>
        Effect.as(
          record({ kind: "claim", liveAck: claim?.liveAck === true }),
          options.claimed ?? 0,
        ),
      ackLiveEvents: (through) => record({ kind: "live-ack", through }),
      // Unless told otherwise, the two events `spooledThenOpen` sends.
      eventsReadThrough: Effect.succeed(options.readThrough ?? 2n),
      ackSpooledEvents: Effect.andThen(record({ kind: "ack" }), Deferred.succeed(acked, undefined)),
    });
    const runtime = fakeService<SealantRuntimeService>({ connect: () => Effect.succeed(session) });
    const sink = fakeService<TelemetrySinkService>({
      openEpoch: () => Effect.succeed({ epochId: "tep_1", resumeFromSequence: null }),
      getMaxSequence: () => Effect.succeed(options.resume ?? null),
      insertLossSpan: (input) => record({ kind: "loss", span: input.span }),
      closeEpoch: (input) =>
        Ref.update(closes, (all) => [
          ...all,
          { reason: input.closeReason, suspicious: input.suspicious },
        ]),
      appendBatch: (input) =>
        options.sinkFails === true
          ? Effect.fail(
              new TelemetrySinkUnexpectedError({
                operation: "appendBatch",
                message: "the database is down",
                cause: undefined,
              }),
            )
          : Effect.as(record({ kind: "stored", events: input.batch }), []),
    });
    const resolver =
      options.resolver ??
      fakeService<ExecutionRunResolverService>({ resolve: () => Effect.succeed(new Map()) });
    const ingester = TelemetryIngesterLayer.makeTelemetryIngester(runtime, sink, resolver);
    return { ingester, seen, acked, closes };
  });

/** Moves the test clock on while the ingester batches and retries. */
const driveClock = Effect.forkChild(Effect.forever(TestClock.adjust("50 millis")));

/** Two spooled events, then a connection that stays open until `hangUp`. */
const spooledThenOpen = (hangUp: Deferred.Deferred<void>) =>
  Stream.concat(
    Stream.fromIterable([event(1n), event(2n)]),
    Stream.fromEffectDrain(Deferred.await(hangUp)),
  );

/** What the fake world saw, as one line per entry: stored event ids, or an acknowledgement. */
const timeline = (all: readonly Seen[]) =>
  all.map((entry) => {
    switch (entry.kind) {
      case "stored":
        return entry.events.map((stored) => stored.eventId).join(",");
      case "claim":
        return entry.liveAck ? "claim live" : "claim";
      case "ack":
        return "ack";
      case "live-ack":
        return `live-ack ${String(entry.through)}`;
      case "loss":
        return `loss ${entry.span.kind}`;
    }
  });

describe("spooled events a daemon keeps until acknowledged", () => {
  it.effect("are acknowledged once the events sent before the claim answered are stored", () =>
    Effect.gen(function* () {
      const hangUp = yield* Deferred.make<void>();
      const { ingester, seen, acked } = yield* world({
        events: spooledThenOpen(hangUp),
        supports: [SPOOL_ACK_CAPABILITY],
        claimed: 2,
      });
      yield* driveClock;
      const run = yield* Effect.forkChild(Effect.scoped(ingester.run(RUN_ID, TARGET)));
      yield* Deferred.await(acked);
      yield* Deferred.succeed(hangUp, undefined);
      yield* Fiber.join(run);

      expect(timeline(yield* Ref.get(seen))).toEqual(["claim", "evt_1,evt_2", "ack"]);
    }),
  );

  it.effect(
    "are claimed without asking a daemon that keeps only spooled events for live ones",
    () =>
      Effect.gen(function* () {
        const hangUp = yield* Deferred.make<void>();
        const { ingester, seen, acked } = yield* world({
          events: spooledThenOpen(hangUp),
          supports: [SPOOL_ACK_CAPABILITY],
          claimed: 2,
        });
        yield* driveClock;
        const run = yield* Effect.forkChild(Effect.scoped(ingester.run(RUN_ID, TARGET)));
        yield* Deferred.await(acked);
        yield* Deferred.succeed(hangUp, undefined);
        yield* Fiber.join(run);

        const all = yield* Ref.get(seen);
        expect(all.filter((entry) => entry.kind === "claim")).toEqual([
          { kind: "claim", liveAck: false },
        ]);
        expect(all.some((entry) => entry.kind === "live-ack")).toBe(false);
      }),
  );

  it.effect("are not acknowledged when the database could not store them", () =>
    Effect.gen(function* () {
      const hangUp = yield* Deferred.make<void>();
      const { ingester, seen } = yield* world({
        events: spooledThenOpen(hangUp),
        supports: [SPOOL_ACK_CAPABILITY],
        claimed: 2,
        sinkFails: true,
      });
      yield* driveClock;
      const exit = yield* Effect.exit(Effect.scoped(ingester.run(RUN_ID, TARGET)));

      // The ingest gave up on the batch; sealantd still holds the events for the next recorder.
      expect(Exit.isFailure(exit)).toBe(true);
      expect((yield* Ref.get(seen)).filter((entry) => entry.kind !== "claim")).toEqual([]);
    }),
  );
});

/** The sequences from `from` through `to`. */
const range = (from: bigint, to: bigint) =>
  Array.from({ length: Number(to - from) + 1 }, (_, index) => from + BigInt(index));

describe("a recorder that reconnects to a busy daemon", () => {
  /** Live event 121 first, then the spooled events `spooled` names, then an open connection. */
  const reconnect = (spooled: readonly bigint[]) =>
    Effect.gen(function* () {
      const hangUp = yield* Deferred.make<void>();
      const { ingester, seen, acked } = yield* world({
        events: Stream.concat(
          Stream.fromIterable([event(121n), ...spooled.map((sequence) => event(sequence))]),
          Stream.fromEffectDrain(Deferred.await(hangUp)),
        ),
        supports: [SPOOL_ACK_CAPABILITY],
        claimed: spooled.length,
        readThrough: BigInt(spooled.length + 1),
        resume: 100n,
      });
      yield* driveClock;
      const run = yield* Effect.forkChild(Effect.scoped(ingester.run(RUN_ID, TARGET)));
      yield* Deferred.await(acked);
      yield* Deferred.succeed(hangUp, undefined);
      yield* Fiber.join(run);
      const all = yield* Ref.get(seen);
      return {
        losses: all.flatMap((entry) => (entry.kind === "loss" ? [entry.span] : [])),
        stored: all.flatMap((entry) =>
          entry.kind === "stored" ? entry.events.map((stored) => stored.sequence) : [],
        ),
      };
    });
  it.effect("records no gap when a live event arrives before the spooled events it follows", () =>
    Effect.gen(function* () {
      const { losses, stored } = yield* reconnect(range(101n, 120n));

      expect(losses).toEqual([]);
      expect(stored.toSorted((a, b) => (a < b ? -1 : 1))).toEqual(range(101n, 121n));
    }),
  );

  it.effect("still records the events the replay never brought as a gap", () =>
    Effect.gen(function* () {
      const { losses } = yield* reconnect(range(105n, 120n));

      expect(losses).toEqual([
        {
          kind: "sequence_gap",
          fromSequence: 101n,
          toSequence: 104n,
          droppedCount: 4n,
          detectedVia: "gap",
        },
      ]);
    }),
  );
});

describe("live events a daemon keeps until acknowledged", () => {
  it.effect("are acknowledged through each committed batch's highest sequence", () =>
    Effect.gen(function* () {
      const incoming = yield* Queue.unbounded<EventEnvelope, Cause.Done>();
      const { ingester, seen } = yield* world({
        events: Stream.fromQueue(incoming),
        supports: [SPOOL_ACK_CAPABILITY, LIVE_ACK_CAPABILITY],
      });
      yield* driveClock;
      const run = yield* Effect.forkChild(Effect.scoped(ingester.run(RUN_ID, TARGET)));
      const until = (lines: number) =>
        Effect.gen(function* () {
          while ((yield* Ref.get(seen)).length < lines) yield* Effect.sleep("10 millis");
        });

      yield* Queue.offerAll(incoming, [event(1n), event(2n)]);
      yield* until(3);
      // A replayed event of an earlier run of sealantd names its own runtime: never acknowledged
      // as live, however high its sequence.
      yield* Queue.offerAll(incoming, [event(900n, { runtimeId: "rt_earlier" }), event(3n)]);
      yield* until(5);
      yield* Queue.end(incoming);
      yield* Fiber.join(run);

      expect(timeline(yield* Ref.get(seen))).toEqual([
        "claim live",
        "evt_1,evt_2",
        "live-ack 2",
        "evt_900,evt_3",
        "live-ack 3",
      ]);
    }),
  );

  it.effect("are acknowledged from the first, sequence 0, on its own batch", () =>
    Effect.gen(function* () {
      const incoming = yield* Queue.unbounded<EventEnvelope, Cause.Done>();
      const { ingester, seen } = yield* world({
        events: Stream.fromQueue(incoming),
        supports: [SPOOL_ACK_CAPABILITY, LIVE_ACK_CAPABILITY],
      });
      yield* driveClock;
      const run = yield* Effect.forkChild(Effect.scoped(ingester.run(RUN_ID, TARGET)));

      // sealantd numbers a run's events from 0.
      yield* Queue.offer(incoming, event(0n));
      while ((yield* Ref.get(seen)).length < 3) yield* Effect.sleep("10 millis");
      yield* Queue.end(incoming);
      yield* Fiber.join(run);

      expect(timeline(yield* Ref.get(seen))).toEqual(["claim live", "evt_0", "live-ack 0"]);
    }),
  );

  it.effect("are not acknowledged when the database could not store them", () =>
    Effect.gen(function* () {
      const hangUp = yield* Deferred.make<void>();
      const { ingester, seen } = yield* world({
        events: spooledThenOpen(hangUp),
        supports: [SPOOL_ACK_CAPABILITY, LIVE_ACK_CAPABILITY],
        sinkFails: true,
      });
      yield* driveClock;
      const exit = yield* Effect.exit(Effect.scoped(ingester.run(RUN_ID, TARGET)));

      // Nothing was committed, so sealantd still holds every live event for the next claim.
      expect(Exit.isFailure(exit)).toBe(true);
      expect(timeline(yield* Ref.get(seen))).toEqual(["claim live"]);
    }),
  );
});

describe("the recording's end", () => {
  const stopped = (runtimeId: string) =>
    event(5n, {
      runtimeId,
      payload: { case: "runtimeStateChanged", value: { state: RuntimeState.STOPPED } },
    });

  it.effect("is a clean shutdown when this run of sealantd says it stopped", () =>
    Effect.gen(function* () {
      const { ingester, closes } = yield* world({
        events: Stream.fromIterable([event(1n), stopped(RUNTIME_ID)]),
        supports: [],
      });
      yield* driveClock;
      yield* Effect.scoped(ingester.run(RUN_ID, TARGET));

      expect(yield* Ref.get(closes)).toEqual([{ reason: "shutdown", suspicious: false }]);
    }),
  );

  it.effect("is not, when the only STOPPED is an earlier run's, replayed from its spool", () =>
    Effect.gen(function* () {
      const { ingester, closes } = yield* world({
        events: Stream.fromIterable([stopped("rt_earlier"), event(1n)]),
        supports: [],
      });
      yield* driveClock;
      yield* Effect.scoped(ingester.run(RUN_ID, TARGET));

      expect(yield* Ref.get(closes)).toEqual([{ reason: "stream-end", suspicious: true }]);
    }),
  );
});

describe("a run lookup the database could not answer", () => {
  it.effect("is asked again for a later batch rather than remembered as no run", () =>
    Effect.gen(function* () {
      const databaseDown = yield* Ref.make(true);
      const resolver: ExecutionRunResolverService = {
        resolve: ({ executionIds }) =>
          Effect.flatMap(Ref.get(databaseDown), (down) =>
            down
              ? Effect.fail(
                  new ExecutionRunLookupError({
                    message: "the database is down",
                    cause: undefined,
                  }),
                )
              : Effect.succeed(new Map([...executionIds].map((id) => [id, id]))),
          ),
      };
      const incoming = yield* Queue.unbounded<EventEnvelope, Cause.Done>();
      const { ingester, seen } = yield* world({
        events: Stream.fromQueue(incoming),
        supports: [],
        resolver,
      });
      yield* driveClock;
      const run = yield* Effect.forkChild(Effect.scoped(ingester.run(RUN_ID, TARGET)));
      const storedBatches = Effect.map(Ref.get(seen), (all) => all.length);
      const untilStored = (count: number) =>
        Effect.gen(function* () {
          while ((yield* storedBatches) < count) yield* Effect.sleep("10 millis");
        });

      yield* Queue.offer(incoming, event(1n, { executionId: SIBLING_RUN_ID }));
      yield* untilStored(1);
      yield* Ref.set(databaseDown, false);
      yield* Queue.offer(incoming, event(2n, { executionId: SIBLING_RUN_ID }));
      yield* untilStored(2);
      yield* Queue.end(incoming);
      yield* Fiber.join(run);

      const attributed = (yield* Ref.get(seen)).flatMap((entry) =>
        entry.kind === "stored" ? entry.events.map((stored) => stored.attributedRunId) : [],
      );
      // While the database was down the event fell back to the default run; once it answered,
      // the same execution id names its run.
      expect(attributed).toEqual([undefined, SIBLING_RUN_ID]);
    }),
  );
});
