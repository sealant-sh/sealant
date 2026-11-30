/**
 * The ingester against a fake daemon, sink and resolver: spooled events a daemon keeps until they
 * are acknowledged are acknowledged only once stored, and a run lookup the database could not
 * answer is asked again for the next batch instead of being remembered as "no run".
 */
import { create } from "@bufbuild/protobuf";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { describe, expect, it } from "@effect/vitest";
import { fakeService } from "@sealant/db/testing/fake-service";
import {
  CapabilitiesSchema,
  EventEnvelopeSchema,
  HealthReportSchema,
  type EventEnvelope,
} from "@sealant/runtime-protocol";
import {
  type SealantRuntimeService,
  type SealantSession,
  SPOOL_ACK_CAPABILITY,
} from "@sealant/workspaces";
import { type Cause, Deferred, Effect, Exit, Fiber, Queue, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";

import { ExecutionRunLookupError, type ExecutionRunResolverService } from "./attribution.js";
import { TelemetrySinkUnexpectedError } from "./errors.js";
import { makeTelemetryIngester } from "./ingester.js";
import type { TelemetrySinkService } from "./sink.js";
import type { NormalizedEvent } from "./types.js";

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
  | { readonly kind: "ack" };

const world = (options: {
  readonly events: Stream.Stream<EventEnvelope>;
  readonly supports: readonly string[];
  readonly claimed?: number;
  readonly sinkFails?: boolean;
  readonly resolver?: ExecutionRunResolverService;
}) =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<readonly Seen[]>([]);
    const acked = yield* Deferred.make<void>();
    const record = (entry: Seen) => Ref.update(seen, (all) => [...all, entry]);
    const session = fakeService<SealantSession>({
      health: Effect.succeed(create(HealthReportSchema, { runtimeId: RUNTIME_ID, state: 2 })),
      capabilities: Effect.succeed(
        create(CapabilitiesSchema, { runtimeId: RUNTIME_ID, supports: [...options.supports] }),
      ),
      events: options.events,
      claimSpooledEvents: Effect.succeed(options.claimed ?? 0),
      // Every event the fake daemon sent before the claim answered: the two below.
      eventsReadThrough: Effect.succeed(2n),
      ackSpooledEvents: Effect.andThen(record({ kind: "ack" }), Deferred.succeed(acked, undefined)),
    });
    const runtime = fakeService<SealantRuntimeService>({ connect: () => Effect.succeed(session) });
    const sink = fakeService<TelemetrySinkService>({
      openEpoch: () => Effect.succeed({ epochId: "tep_1", resumeFromSequence: null }),
      getMaxSequence: () => Effect.succeed(null),
      insertLossSpan: () => Effect.void,
      closeEpoch: () => Effect.void,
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
    const ingester = makeTelemetryIngester(runtime, sink, resolver);
    return { ingester, seen, acked };
  });

/** Moves the test clock on while the ingester batches and retries. */
const driveClock = Effect.forkChild(Effect.forever(TestClock.adjust("50 millis")));

/** Two spooled events, then a connection that stays open until `hangUp`. */
const spooledThenOpen = (hangUp: Deferred.Deferred<void>) =>
  Stream.concat(
    Stream.fromIterable([event(1n), event(2n)]),
    Stream.fromEffectDrain(Deferred.await(hangUp)),
  );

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

      const order = (yield* Ref.get(seen)).map((entry) =>
        entry.kind === "ack" ? "ack" : entry.events.map((stored) => stored.eventId).join(","),
      );
      expect(order).toEqual(["evt_1,evt_2", "ack"]);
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
      expect(yield* Ref.get(seen)).toEqual([]);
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
