import { Context, type Effect } from "effect";

import type { WorkspaceBuildJob } from "../../../schema.js";
import type {
  ClaimNextWorkspaceBuildJobInput,
  MarkWorkspaceBuildJobRunningInput,
  ClaimWorkspaceBuildJobByIdInput,
  MarkWorkspaceBuildJobSucceededInput,
  RecordWorkspaceBuildJobProgressInput,
  MarkWorkspaceBuildJobFailedInput,
  WorkspaceBuildJobRepoError,
} from "../shared.js";

export interface WorkspaceBuildJobStateRepoService {
  readonly claimNextQueuedJob: (
    input: ClaimNextWorkspaceBuildJobInput,
  ) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;

  readonly claimJobById: (
    input: ClaimWorkspaceBuildJobByIdInput,
  ) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;

  readonly markJobRunning: (
    input: MarkWorkspaceBuildJobRunningInput,
  ) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;

  readonly markJobSucceeded: (
    input: MarkWorkspaceBuildJobSucceededInput,
  ) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;

  readonly markJobFailed: (
    input: MarkWorkspaceBuildJobFailedInput,
  ) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;

  /**
   * Record the build's progress and renew the claim's lease. Answers false when the claim no
   * longer holds the job (it was taken over, or the job settled): nothing was written.
   */
  readonly recordJobProgress: (
    input: RecordWorkspaceBuildJobProgressInput,
  ) => Effect.Effect<boolean, WorkspaceBuildJobRepoError>;

  /**
   * Fail a job whose image is not built yet (`queued` or `running`), because its workspace was
   * stopped. The worker building it finds out at its next progress write (it no longer holds a
   * running job) and stops; a fenced success can no longer land, so nothing launches. Answers the
   * job when it was cancelled, null when it had already settled.
   */
  readonly cancelUnbuiltJob: (input: {
    readonly id: string;
    readonly errorMessage: string;
    readonly errorCode: string;
  }) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;

  /**
   * Fail the jobs (at most `limit`) claimed as many times as their `maxAttempts` allows whose
   * last claim also ended without settling them: a job that crashes every worker that builds it
   * is failed instead of claimed again forever. Answers the jobs it failed.
   */
  readonly failExhaustedJobs: (input: {
    readonly now: Date;
    readonly limit: number;
    readonly errorMessage: string;
    readonly errorCode: string;
  }) => Effect.Effect<Array<WorkspaceBuildJob>, WorkspaceBuildJobRepoError>;
}

/**
 * A workspace build job's claim and the state it moves through: running, its progress, and its
 * end in success, failure, cancellation or exhausted attempts.
 */
export class WorkspaceBuildJobStateRepo extends Context.Service<
  WorkspaceBuildJobStateRepo,
  WorkspaceBuildJobStateRepoService
>()("@sealant/db/repositories/workspace-build-jobs/state/WorkspaceBuildJobStateRepo") {}
