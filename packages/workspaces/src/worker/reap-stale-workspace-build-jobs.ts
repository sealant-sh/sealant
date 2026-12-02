import {
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceBuildJobRepoLive,
  SealantDB,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceRuntimeInstanceRepoLive,
} from "@sealant/db";
import { runObservedPromise } from "@sealant/observability";
import { Cause, Clock, Effect, Layer } from "effect";

import { asLaunchFollowUp } from "./launch-trace.js";
import {
  processWorkspaceBuildJob,
  processWorkspaceBuildJobEffect,
  type ProcessWorkspaceBuildJobEffectOptions,
  type ProcessWorkspaceBuildJobOptions,
} from "./process-workspace-build-job.js";

export interface ReapStaleWorkspaceBuildJobsOptions extends Omit<
  ProcessWorkspaceBuildJobOptions,
  "jobId" | "parentSpan"
> {
  /** Upper bound on jobs re-driven per tick, so a sweep can't run unbounded. Defaults to 5. */
  readonly maxReapsPerTick?: number;
}

const DEFAULT_MAX_REAPS_PER_TICK = 5;

/** {@link reapStaleWorkspaceBuildJobs} with its options' `db` left to the repositories in context. */
export interface ReapStaleWorkspaceBuildJobsEffectOptions extends Omit<
  ProcessWorkspaceBuildJobEffectOptions,
  "jobId"
> {
  readonly maxReapsPerTick?: number;
  /**
   * Hands a recoverable job back to the build queue, whose consumers (at most their prefetch at
   * once) build it, instead of building it inside the pass beside them. Without it, the pass
   * builds the job itself.
   */
  readonly redrive?: (jobId: string) => Effect.Effect<void, unknown>;
  /**
   * A queued job is the reaper's only once it has waited this long: until then its own delivery
   * is on its way to a consumer. Defaults to {@link QUEUED_REDRIVE_AFTER_MS}.
   */
  readonly queuedRedriveAfterMs?: number;
}

/** How long a queued build job waits for its own delivery before the reaper sends it another. */
export const QUEUED_REDRIVE_AFTER_MS = 2 * 60_000;

export const EXHAUSTED_BUILD_JOB_ERROR_CODE = "build-attempts-exhausted";

/**
 * One reaper pass over the repositories in context.
 *
 * - A job claimed as many times as its `maxAttempts` allows, whose last claim also ended without
 *   settling it, is failed with its run: each worker that built it crashed or was killed.
 * - Each other recoverable job (a claim whose lease lapsed, a queued job whose delivery is
 *   overdue) is handed back to the build queue with `redrive`, or, without it, re-driven through
 *   {@link processWorkspaceBuildJobEffect} here, as a trace of its own linked to its launch. A job
 *   that fails (or whose claim another worker took) is logged and the pass goes on.
 */
export const reapStaleWorkspaceBuildJobsEffect = Effect.fn("sealant.workspace.reap_stale_builds")(
  function* (options: ReapStaleWorkspaceBuildJobsEffectOptions) {
    const { maxReapsPerTick, redrive, queuedRedriveAfterMs, ...effectBase } = options;
    const jobs = yield* WorkspaceBuildJobRepo;
    const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
    const attempts = yield* WorkspaceAttemptRepo;
    const now = new Date(yield* Clock.currentTimeMillis);
    const limit = maxReapsPerTick ?? DEFAULT_MAX_REAPS_PER_TICK;

    for (const job of yield* jobs.failExhaustedJobs({
      now,
      limit,
      errorCode: EXHAUSTED_BUILD_JOB_ERROR_CODE,
      errorMessage:
        "The workspace's image build was started the most times it may be, and each time the worker building it stopped before it finished.",
    })) {
      yield* Effect.logWarning("Build job failed: its attempts are exhausted").pipe(
        Effect.annotateLogs({ jobId: job.id, attempts: job.attemptCount }),
      );
      if (job.runId !== null) {
        yield* attempts
          .markAttemptFailed({ id: job.runId })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(`Reaper: failing the run of build job ${job.id} failed.`, cause),
            ),
          );
      }
    }

    const candidates = yield* jobs.listRecoverableJobs({
      now,
      limit,
      ...(redrive === undefined
        ? {}
        : {
            queuedBefore: new Date(
              now.getTime() - (queuedRedriveAfterMs ?? QUEUED_REDRIVE_AFTER_MS),
            ),
          }),
    });

    if (redrive !== undefined) {
      let sent = 0;
      for (const job of candidates) {
        const ok = yield* redrive(job.id).pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning(`Reaper: re-queueing build job ${job.id} failed.`, cause).pipe(
                  Effect.as(false),
                ),
          ),
        );
        if (ok) sent += 1;
      }
      return sent;
    }

    let reaped = 0;
    for (const job of candidates) {
      const instance =
        job.runId === null
          ? undefined
          : yield* runtimeInstances
              .getRuntimeInstanceByRunId(job.runId)
              .pipe(Effect.orElseSucceed(() => undefined));
      const ok = yield* processWorkspaceBuildJobEffect({ ...effectBase, jobId: job.id }).pipe(
        Effect.as(true),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning(`Reaper: reprocessing build job ${job.id} failed.`, cause).pipe(
              Effect.as(false),
            ),
        ),
        asLaunchFollowUp("sealant.workspace.redrive_build", instance, {
          "sealant.job_id": job.id,
          ...(job.runId === null ? {} : { "sealant.run_id": job.runId }),
        }),
      );
      if (ok) reaped += 1;
    }
    return reaped;
  },
);

/**
 * Re-drive queued jobs and expired worker claims through the normal, atomically claimed path. Each
 * re-driven job is a trace of its own (`sealant.workspace.redrive_build`), linked to its launch
 * when the launch got far enough to record one.
 */
export const reapStaleWorkspaceBuildJobs = async (
  options: ReapStaleWorkspaceBuildJobsOptions,
): Promise<number> => {
  const { db, maxReapsPerTick, ...effectBase } = options;
  const maxReaps = maxReapsPerTick ?? DEFAULT_MAX_REAPS_PER_TICK;

  const dataAccessLayer = Layer.mergeAll(
    WorkspaceBuildJobRepoLive,
    WorkspaceRuntimeInstanceRepoLive,
  ).pipe(Layer.provide(Layer.succeed(SealantDB, db)));

  const program = Effect.gen(function* () {
    const jobs = yield* WorkspaceBuildJobRepo;
    const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
    const candidates = yield* jobs.listRecoverableJobs({ now: new Date(), limit: maxReaps });

    let reaped = 0;
    for (const job of candidates) {
      const instance =
        job.runId === null
          ? undefined
          : yield* runtimeInstances
              .getRuntimeInstanceByRunId(job.runId)
              .pipe(Effect.orElseSucceed(() => undefined));
      // Best-effort per job: a failure (or a lost claim race -> null) must not abort the sweep.
      const ok = yield* Effect.currentSpan.pipe(
        Effect.flatMap((span) =>
          Effect.tryPromise(() =>
            processWorkspaceBuildJob({ ...effectBase, db, jobId: job.id, parentSpan: span }),
          ),
        ),
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning(`Reaper: reprocessing build job ${job.id} failed.`, cause).pipe(
            Effect.as(false),
          ),
        ),
        asLaunchFollowUp("sealant.workspace.redrive_build", instance, {
          "sealant.job_id": job.id,
          ...(job.runId === null ? {} : { "sealant.run_id": job.runId }),
        }),
      );
      if (ok) {
        reaped += 1;
      }
    }
    return reaped;
  });

  return runObservedPromise(program.pipe(Effect.provide(dataAccessLayer)));
};
