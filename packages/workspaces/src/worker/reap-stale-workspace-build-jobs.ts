import {
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceBuildJobStateRepo,
} from "@sealant/db";
import { Cause, Clock, Effect } from "effect";

import { asLaunchFollowUp } from "./launch-trace.js";
import {
  processWorkspaceBuildJobEffect,
  type ProcessWorkspaceBuildJobEffectOptions,
} from "./process-workspace-build-job.js";

const DEFAULT_MAX_REAPS_PER_TICK = 5;

/** One reaper pass's options; its repositories come from context. */
export interface ReapStaleWorkspaceBuildJobsEffectOptions<E = never> extends Omit<
  ProcessWorkspaceBuildJobEffectOptions,
  "jobId"
> {
  /** Upper bound on jobs re-driven per tick, so a sweep can't run unbounded. Defaults to 5. */
  readonly maxReapsPerTick?: number;
  /**
   * Hands a recoverable job back to the build queue, whose consumers (at most their prefetch at
   * once) build it, instead of building it inside the pass beside them. Without it, the pass
   * builds the job itself.
   */
  readonly redrive?: (jobId: string) => Effect.Effect<void, E>;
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
  function* <E = never>(options: ReapStaleWorkspaceBuildJobsEffectOptions<E>) {
    const { maxReapsPerTick, redrive, queuedRedriveAfterMs, ...effectBase } = options;
    const jobs = yield* WorkspaceBuildJobRepo;
    const jobStates = yield* WorkspaceBuildJobStateRepo;
    const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
    const attempts = yield* WorkspaceAttemptRepo;
    const now = new Date(yield* Clock.currentTimeMillis);
    const limit = maxReapsPerTick ?? DEFAULT_MAX_REAPS_PER_TICK;

    for (const job of yield* jobStates.failExhaustedJobs({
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
            Effect.catch((error) =>
              Effect.logWarning(
                `Reaper: failing the run of build job ${job.id} failed.`,
                Cause.fail(error),
              ),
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
          Effect.catch((error) =>
            Effect.logWarning(
              `Reaper: re-queueing build job ${job.id} failed.`,
              Cause.fail(error),
            ).pipe(Effect.as(false)),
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
        // Reprocessing runs the whole job, as the queue's consumer does: like it, this is the
        // job's supervision boundary, so one job's defect is logged and the reaper goes on.
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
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
