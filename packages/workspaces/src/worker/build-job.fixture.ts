/**
 * Promise entries to the build-job pipeline over one database handle, for the database suites
 * that drive it step by step. The worker runs the Effects themselves on its one layer graph
 * (`processWorkspaceBuildJobEffect`, `reapStaleWorkspaceBuildJobsEffect`); nothing in production
 * builds repositories per call like this.
 */
import {
  type DB,
  SealantDB,
  WorkspaceBuildJobRepo,
  WorkspaceRuntimeInstanceRepo,
  ConnectedAccountRepoLayer,
  ConnectedAccountSyncRepoLayer,
  ConnectedAccountBindingRepoLayer,
  WorkspaceBuildJobRepoLayer,
  WorkspaceBuildJobStateRepoLayer,
  WorkspaceCaptureDrainRepoLayer,
  WorkspaceCaptureObservationRepoLayer,
  WorkspaceCaptureDeletionRepoLayer,
  WorkspaceCaptureRecoveryRepoLayer,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  CredentialPlacementRepoLayer,
  DatabaseTransactionLayer,
  GitHubInstallationRepoLayer,
  GitHubInstallationRepositoryCacheRepoLayer,
  ResourceDomainRepoLayer,
  WorkspaceAttemptRepoLayer,
  WorkspaceCredentialHomeRepoLayer,
  WorkspaceEgressRepoLayer,
  WorkspaceRepoLayer,
} from "@sealant/db";
import { Effect, Layer, type Tracer } from "effect";

import { runtimeCall } from "../runtime/runtime-call.js";
import { asLaunchFollowUp } from "./launch-trace.js";
import {
  processWorkspaceBuildJobEffect,
  type ProcessWorkspaceBuildJobEffectOptions,
} from "./process-workspace-build-job.js";

export interface ProcessWorkspaceBuildJobOptions extends ProcessWorkspaceBuildJobEffectOptions {
  readonly db: DB;
  /** The delivery's span: the build is traced beneath it. */
  readonly parentSpan?: Tracer.AnySpan;
}

/** The repositories the pipeline yields, over `db`. */
const repositoriesOver = (db: DB) =>
  Layer.mergeAll(
    ResourceDomainRepoLayer.layer,
    WorkspaceBuildJobRepoLayer.layer,
    WorkspaceBuildJobStateRepoLayer.layer,
    WorkspaceRuntimeInstanceRepoLayer.layer,
    WorkspaceRuntimeLaunchRepoLayer.layer,
    WorkspaceRuntimeRemainsRepoLayer.layer,
    WorkspaceRepoLayer.layer,
    WorkspaceAttemptRepoLayer.layer,
    WorkspaceCaptureDrainRepoLayer.layer,
    WorkspaceCaptureObservationRepoLayer.layer,
    WorkspaceCaptureDeletionRepoLayer.layer,
    WorkspaceCaptureRecoveryRepoLayer.layer,
    WorkspaceEgressRepoLayer.layer,
    GitHubInstallationRepoLayer.layer,
    GitHubInstallationRepositoryCacheRepoLayer.layer,
    ConnectedAccountRepoLayer.layer,
    ConnectedAccountSyncRepoLayer.layer,
    ConnectedAccountBindingRepoLayer.layer,
    WorkspaceCredentialHomeRepoLayer.layer,
    CredentialPlacementRepoLayer.layer,
    DatabaseTransactionLayer.layer,
  ).pipe(Layer.provide(Layer.succeed(SealantDB, db)));

/** One build job, as a delivery processes it; a failed job rejects with its processing error. */
export const processWorkspaceBuildJob = (options: ProcessWorkspaceBuildJobOptions) => {
  const { db, parentSpan, ...effectOptions } = options;
  const program = processWorkspaceBuildJobEffect(effectOptions).pipe(
    Effect.provide(repositoriesOver(db)),
  );
  return Effect.runPromise(
    parentSpan === undefined ? program : Effect.withParentSpan(program, parentSpan),
  );
};

/**
 * Re-drives queued jobs and expired claims through {@link processWorkspaceBuildJob}, each as a
 * trace of its own linked to its launch; a job that fails is logged and the pass goes on.
 */
export const reapStaleWorkspaceBuildJobs = (
  options: Omit<ProcessWorkspaceBuildJobOptions, "jobId" | "parentSpan"> & {
    readonly maxReapsPerTick?: number;
  },
): Promise<number> => {
  const { db, maxReapsPerTick, ...effectBase } = options;
  const program = Effect.gen(function* () {
    const jobs = yield* WorkspaceBuildJobRepo;
    const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
    const candidates = yield* jobs.listRecoverableJobs({
      now: new Date(),
      limit: maxReapsPerTick ?? 5,
    });
    let reaped = 0;
    for (const job of candidates) {
      const instance =
        job.runId === null
          ? undefined
          : yield* runtimeInstances
              .getRuntimeInstanceByRunId(job.runId)
              .pipe(Effect.orElseSucceed(() => undefined));
      const ok = yield* Effect.currentSpan.pipe(
        Effect.flatMap((span) =>
          runtimeCall("reprocessing the build job", () =>
            processWorkspaceBuildJob({
              ...effectBase,
              db,
              jobId: job.id,
              parentSpan: span,
            }),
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
      if (ok) reaped += 1;
    }
    return reaped;
  });
  return Effect.runPromise(program.pipe(Effect.provide(repositoriesOver(db))));
};
