/**
 * Records every RUNNING INTERACTIVE RUN's telemetry (one-shot harness runs are ingested inline by
 * the run-exec worker): one ingester per run, on its own control connection to the run's runtime,
 * for as long as the run runs.
 *
 * Of several workers, the one holding the run's lease (`telemetry_ingest_leases`) records it: a
 * worker claims the lease before it connects, renews it while it records, and releases it when
 * it stops, so a run is recorded once however many workers run, and a worker that died stops
 * holding its runs once their leases expire. Within a worker, a `FiberMap` keyed by run holds at
 * most one ingester per run and interrupts every one when the worker stops, releasing their leases.
 *
 * A run starts recording when its `run.status` event says it is running (session creation waits
 * for its record to start before it opens the PTY), and stops when one says it no longer is. A
 * sweep every 30 seconds, and every `resync`, reads which interactive runs are running: it starts
 * what an event missed, takes over runs whose holder's lease expired, and stops what is no longer
 * running. Events and sweeps are handled one at a time, in order.
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import {
  ControlPlaneEventBus,
  type ControlPlaneBusEvent,
  RunRepo,
  type RunRepoError,
  TelemetryIngestLeases,
  WorkspaceRepo,
  type WorkspaceRepoError,
  WorkspaceRuntimeInstanceRepo,
  type WorkspaceRuntimeInstanceRepoError,
} from "@sealant/db";
import { logFailure } from "@sealant/observability";
import { TelemetryIngester } from "@sealant/telemetry";
import { sealantTargetForRuntimeInstance, type SealantTarget } from "@sealant/workspaces";
import {
  Cause,
  Clock,
  Context,
  Effect,
  FiberMap,
  Layer,
  Option,
  Schedule,
  Schema,
  type Scope,
  Stream,
} from "effect";

import { WorkspaceTargets } from "./workspaces/targets/service.js";

/** How long a lease holds without a renewal, how often its holder renews it, and the sweep's pace. */
export const LEASE_TTL_MILLIS = 30_000;
export const LEASE_RENEW_EVERY = "10 seconds";
export const SWEEP_EVERY = "30 seconds";

/** Between failed ingests of a run this worker holds: half a second, doubling to 30 seconds. */
const reingest = Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("30 seconds")]);

/** The interactive run a worker records: its id and the workspace whose runtime it runs on. */
export interface RecordedRun {
  readonly id: string;
  readonly workspaceId: string;
}

/** The worker's lease on a run expired and another worker took it. */
class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", {}) {}

/** The run's workspace has no ready runtime this worker can reach (yet). */
class NoRuntime extends Schema.TaggedError<NoRuntime>()("NoRuntime", {}) {}

/** How this worker reaches the runtime a run runs on. */
export class RunTargets extends Context.Service<
  RunTargets,
  {
    /** The run's workspace's ready runtime, or none when it has none this worker can reach. */
    readonly resolve: (
      run: RecordedRun,
    ) => Effect.Effect<
      Option.Option<SealantTarget>,
      WorkspaceRepoError | WorkspaceRuntimeInstanceRepoError
    >;
  }
>()("@sealant/worker/workers/telemetry-ingest/RunTargets") {}

/**
 * Run targets from the workspace's latest runtime instance, reached with the assembly's exec target
 * options (Boat's control relay included).
 */
const makeRunTargets: Effect.Effect<
  RunTargets["Service"],
  never,
  WorkspaceTargets | WorkspaceRepo | WorkspaceRuntimeInstanceRepo
> = Effect.gen(function* () {
  const { targetOptions } = yield* WorkspaceTargets;
  const workspaces = yield* WorkspaceRepo;
  const instances = yield* WorkspaceRuntimeInstanceRepo;
  const resolve = Effect.fn("sealant.telemetry.resolve_run_target")(function* (run: RecordedRun) {
    const workspace = yield* workspaces.getWorkspaceById(run.workspaceId);
    if (workspace === undefined || workspace.latestRunId === null) return Option.none();
    const instance = yield* instances.getRuntimeInstanceByRunId(workspace.latestRunId);
    if (instance === undefined || instance.status !== "ready") return Option.none();
    const target = sealantTargetForRuntimeInstance(instance, targetOptions);
    if (target === undefined) {
      yield* Effect.logWarning(
        "no control target for a ready runtime instance; the run is not recorded",
      ).pipe(Effect.annotateLogs({ runId: run.id, adapter: instance.adapter }));
    }
    return Option.fromUndefinedOr(target);
  });
  return RunTargets.of({ resolve });
});

export const layerRunTargets: Layer.Layer<
  RunTargets,
  never,
  WorkspaceTargets | WorkspaceRepo | WorkspaceRuntimeInstanceRepo
> = Layer.effect(RunTargets, makeRunTargets);

export const make: Effect.Effect<
  void,
  never,
  | TelemetryIngester
  | RunRepo
  | RunTargets
  | TelemetryIngestLeases
  | ControlPlaneEventBus
  | Scope.Scope
> = Effect.gen(function* () {
  const ingester = yield* TelemetryIngester;
  const runs = yield* RunRepo;
  const targets = yield* RunTargets;
  const leases = yield* TelemetryIngestLeases;
  const bus = yield* ControlPlaneEventBus;
  const owner = yield* Effect.sync(
    () => `telemetry-${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  const ingests = yield* FiberMap.make<string>();

  const lease = (runId: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => ({
      runId,
      owner,
      now: new Date(now),
      ttlMillis: LEASE_TTL_MILLIS,
    }));

  /** Renews the lease until it is lost; a renewal the database fails is tried again. */
  const holdLease = (runId: string) =>
    Effect.gen(function* () {
      const held = yield* lease(runId).pipe(
        Effect.flatMap(leases.renew),
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 3 }),
      );
      if (!held) return yield* new LeaseLost();
    }).pipe(Effect.delay(LEASE_RENEW_EVERY), Effect.forever);

  /** Ingests the run, again after each failure (a runtime not ready yet, a dropped connection). */
  const ingest = (run: RecordedRun) =>
    Effect.gen(function* () {
      const target = yield* targets.resolve(run);
      if (Option.isNone(target)) return yield* new NoRuntime();
      yield* Effect.scoped(ingester.run(run.id, target.value));
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("telemetry ingest of a run failed; retrying").pipe(
          Effect.annotateLogs({ error: String(error) }),
        ),
      ),
      Effect.retry(reingest),
    );

  /** Records one run for as long as this worker holds its lease and the run's stream lasts. */
  const record = (run: RecordedRun) =>
    Effect.scoped(
      Effect.gen(function* () {
        const claimed = yield* Effect.acquireRelease(
          lease(run.id).pipe(Effect.flatMap(leases.claim)),
          (held) =>
            held
              ? leases
                  .release({ runId: run.id, owner })
                  .pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("could not release a telemetry ingest lease").pipe(
                        Effect.annotateLogs({ error: String(error.cause) }),
                      ),
                    ),
                  )
              : Effect.void,
        );
        // Another worker records it; a later sweep takes it over if that worker's lease expires.
        if (!claimed) return;
        yield* Effect.raceFirst(ingest(run), holdLease(run.id));
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("stopped recording a run").pipe(
              Effect.annotateLogs({ cause: Cause.pretty(cause) }),
            ),
      ),
      Effect.annotateLogs({ runId: run.id }),
    );

  const start = (run: RecordedRun) =>
    FiberMap.run(ingests, run.id, record(run), { onlyIfMissing: true }).pipe(Effect.asVoid);

  /** Starts every running interactive run this worker does not record, and stops the rest. */
  const sweep = Effect.gen(function* () {
    const running = yield* runs.listRunningInteractiveRuns();
    const ids = new Set(running.map((run) => run.id));
    for (const [runId] of ingests) {
      if (!ids.has(runId)) yield* FiberMap.remove(ingests, runId);
    }
    yield* Effect.forEach(running, start, { discard: true });
  });

  const onEvent = (event: ControlPlaneBusEvent): Effect.Effect<void, RunRepoError> => {
    if (event.type === "resync") return sweep;
    if (event.type !== "run.status") return Effect.void;
    if (event.status !== "running") return FiberMap.remove(ingests, event.runId);
    return runs
      .getRunById(event.runId)
      .pipe(
        Effect.flatMap((run) =>
          run !== undefined && run.mode === "interactive" && run.status === "running"
            ? start(run)
            : Effect.void,
        ),
      );
  };

  const events = yield* bus.subscribe;
  const sweeps = Stream.tick(SWEEP_EVERY).pipe(
    Stream.map(() => Option.none<ControlPlaneBusEvent>()),
  );
  const handle = (
    trigger: Option.Option<ControlPlaneBusEvent>,
  ): Effect.Effect<void, RunRepoError> => (Option.isNone(trigger) ? sweep : onEvent(trigger.value));
  yield* Stream.merge(events.pipe(Stream.map(Option.some)), sweeps).pipe(
    Stream.runForEach((trigger) =>
      handle(trigger).pipe(
        Effect.catch((error) =>
          Effect.logWarning("telemetry worker could not read which runs to record").pipe(
            Effect.annotateLogs({ error: String(error) }),
          ),
        ),
      ),
    ),
    // A defect here ends the loop that picks which runs are recorded: said, not silent.
    logFailure("telemetry worker stopped choosing which runs to record"),
    Effect.forkScoped,
  );
});

/** The telemetry worker: recording runs for as long as the layer's scope lives. */
export const layer: Layer.Layer<
  never,
  never,
  TelemetryIngester | RunRepo | RunTargets | TelemetryIngestLeases | ControlPlaneEventBus
> = Layer.effectDiscard(make);
