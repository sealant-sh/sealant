/**
 * The telemetry worker records each running interactive run on one worker at a time: the one that
 * holds the run's lease. A second worker takes a run over once the first released it or its lease
 * expired, and a `run.status` event starts or stops a recording without waiting for the sweep.
 *
 * The leases and the event bus are their faithful in-memory implementations, shared by the
 * workers as a database would be; the ingester is a fake that records how many of it run per run.
 */
import { describe, expect, it } from "@effect/vitest";
import type { ControlPlaneEvent } from "@sealant/api-contracts";
import {
  ControlPlaneEventBusLayer,
  ControlPlaneEventBusTest,
  RunRepo,
  TelemetryIngestLeases,
  TelemetryIngestLeasesLayer,
  type Run,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runRow } from "@sealant/db/testing/rows";
import { TelemetryIngester } from "@sealant/telemetry";
import { Clock, Context, Effect, Exit, Layer, Option, Ref, Scope } from "effect";
import { TestClock } from "effect/testing";

import * as TelemetryIngest from "./telemetry-ingest/layer.js";
import { RunTargets } from "./telemetry-ingest/service.js";

const RUN = runRow({
  id: "run_1",
  workspaceId: "wks_1",
  ownerUserId: "usr_1",
  mode: "interactive",
  status: "running",
});

/** The ingesters running now, per run, and how many were ever started. */
class Ingests extends Context.Service<
  Ingests,
  {
    readonly running: Ref.Ref<ReadonlyMap<string, number>>;
    readonly started: Ref.Ref<number>;
  }
>()("@sealant/worker/workers/telemetry-ingest/Ingests/Test") {}

/** The runs the database holds. */
class Runs extends Context.Service<Runs, Ref.Ref<ReadonlyArray<Run>>>()(
  "@sealant/worker/workers/telemetry-ingest/Runs/Test",
) {}

const bump = (runId: string, by: number) => (running: ReadonlyMap<string, number>) =>
  new Map(running).set(runId, (running.get(runId) ?? 0) + by);

const IngestsLayer = Layer.effect(
  Ingests,
  Effect.all({ running: Ref.make<ReadonlyMap<string, number>>(new Map()), started: Ref.make(0) }),
);

/** An ingester that runs until it is interrupted, counted while it runs. */
const IngesterLayer = Layer.effect(
  TelemetryIngester,
  Effect.map(Effect.service(Ingests), ({ running, started }) =>
    TelemetryIngester.of({
      run: (runId) =>
        Effect.acquireRelease(
          Ref.update(running, bump(runId, 1)).pipe(
            Effect.andThen(Ref.update(started, (n) => n + 1)),
          ),
          () => Ref.update(running, bump(runId, -1)),
        ).pipe(Effect.andThen(Effect.never)),
    }),
  ),
);

const RunRepoLayer = Layer.effect(
  RunRepo,
  Effect.map(Effect.service(Runs), (runs) =>
    fakeService<RunRepo["Service"]>({
      listRunningInteractiveRuns: () =>
        Effect.map(Ref.get(runs), (rows) =>
          rows.filter((row) => row.status === "running" && row.mode === "interactive"),
        ),
      getRunById: (id) => Effect.map(Ref.get(runs), (rows) => rows.find((row) => row.id === id)),
    }),
  ),
);

const RunTargetsLayer = Layer.succeed(
  RunTargets,
  RunTargets.of({
    resolve: () =>
      Effect.succeed(
        Option.some({ kind: "unix-socket" as const, socketPath: "/run/sealantd.sock" }),
      ),
  }),
);

/** What several workers share: the database (runs, leases) and the events it sends. */
const SharedLayer = Layer.mergeAll(IngesterLayer, RunRepoLayer, RunTargetsLayer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      IngestsLayer,
      Layer.effect(Runs, Ref.make<ReadonlyArray<Run>>([])),
      TelemetryIngestLeasesLayer.layerMemory,
      ControlPlaneEventBusLayer.layerMemory,
    ),
  ),
);

/** Starts one worker in a scope of its own, so a test can stop it alone. */
const startWorker = Effect.gen(function* () {
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  yield* TelemetryIngest.make.pipe(Scope.provide(scope));
  yield* settle;
  return scope;
});

/** Lets every fiber run what it can without the clock moving. */
const settle = Effect.repeat(Effect.yieldNow, { times: 100 });

const running = Effect.gen(function* () {
  const ingests = yield* Ingests;
  return (yield* Ref.get(ingests.running)).get(RUN.id) ?? 0;
});
const started = Effect.gen(function* () {
  const ingests = yield* Ingests;
  return yield* Ref.get(ingests.started);
});

/** Whether `owner` could take the run's lease now: no one else holds it. */
const leaseFree = Effect.gen(function* () {
  const leases = yield* TelemetryIngestLeases;
  const now = new Date(yield* Clock.currentTimeMillis);
  const free = yield* leases.claim({ runId: RUN.id, owner: "probe", now, ttlMillis: 1 });
  if (free) yield* leases.release({ runId: RUN.id, owner: "probe" });
  return free;
});

const publish = (event: ControlPlaneEvent) =>
  Effect.gen(function* () {
    const bus = yield* ControlPlaneEventBusTest;
    yield* bus.publish(event);
    yield* settle;
  });

const runStatus = (status: Run["status"]): ControlPlaneEvent => ({
  type: "run.status",
  runId: RUN.id,
  workspaceId: RUN.workspaceId,
  ownerUserId: RUN.ownerUserId,
  status,
  updatedAt: "2026-11-29T00:00:00.000Z",
});

const setRuns = (rows: ReadonlyArray<Run>) =>
  Effect.gen(function* () {
    yield* Ref.set(yield* Runs, rows);
  });

describe("the telemetry worker", () => {
  it.effect(
    "records a run on one of two workers, and the other takes it once the first stops",
    () =>
      Effect.gen(function* () {
        yield* setRuns([RUN]);
        const first = yield* startWorker;
        yield* startWorker;
        expect(yield* running).toBe(1);

        // The holder renews its lease, so the second worker's sweeps leave the run alone.
        yield* TestClock.adjust("35 seconds");
        expect(yield* running).toBe(1);
        expect(yield* started).toBe(1);

        // Stopping the first worker ends its ingester and releases the lease before it expires.
        yield* Scope.close(first, Exit.void);
        yield* settle;
        expect(yield* running).toBe(0);
        expect(yield* leaseFree).toBe(true);

        // The second worker's next sweep takes the run over.
        yield* TestClock.adjust("25 seconds");
        expect(yield* running).toBe(1);
        expect(yield* started).toBe(2);
      }).pipe(Effect.provide(SharedLayer)),
  );

  it.effect("takes over a run whose holder died once its lease expires", () =>
    Effect.gen(function* () {
      yield* setRuns([RUN]);
      // A worker claimed the run at 0 and died: nothing renews or releases its lease.
      const leases = yield* TelemetryIngestLeases;
      yield* leases.claim({
        runId: RUN.id,
        owner: "dead-worker",
        now: new Date(0),
        ttlMillis: TelemetryIngest.LEASE_TTL_MILLIS,
      });

      yield* startWorker;
      yield* TestClock.adjust("29 seconds");
      expect(yield* running).toBe(0);

      yield* TestClock.adjust("1 second");
      expect(yield* running).toBe(1);
    }).pipe(Effect.provide(SharedLayer)),
  );

  it.effect("starts and stops recording on run.status events, without waiting for a sweep", () =>
    Effect.gen(function* () {
      yield* startWorker;
      expect(yield* running).toBe(0);

      // The run is created and marked running after the worker's sweep; its event starts it.
      yield* setRuns([RUN]);
      yield* publish(runStatus("running"));
      expect(yield* running).toBe(1);

      yield* setRuns([{ ...RUN, status: "completed" }]);
      yield* publish(runStatus("completed"));
      expect(yield* running).toBe(0);
      expect(yield* leaseFree).toBe(true);
    }).pipe(Effect.provide(SharedLayer)),
  );
});
