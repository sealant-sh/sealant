import type { NativePublicationKey } from "@sealant/validators";
import { Context, type Effect } from "effect";

import type { WorkspaceBuildJob, WorkspaceBuildJobStatus } from "../../../schema.js";
import type {
  PublishedWorkspaceImage,
  EnqueueWorkspaceBuildJobInput,
  WorkspaceBuildJobRepoError,
} from "../shared.js";

export interface WorkspaceBuildJobRepoService {
  readonly insertQueuedJob: (
    input: EnqueueWorkspaceBuildJobInput,
  ) => Effect.Effect<WorkspaceBuildJob, WorkspaceBuildJobRepoError>;

  readonly getJobById: (
    id: string,
  ) => Effect.Effect<WorkspaceBuildJob | undefined, WorkspaceBuildJobRepoError>;

  readonly getJobByIdempotencyKey: (
    idempotencyKey: string,
  ) => Effect.Effect<WorkspaceBuildJob | undefined, WorkspaceBuildJobRepoError>;

  readonly getLatestJobByRunId: (
    runId: string,
  ) => Effect.Effect<WorkspaceBuildJob | undefined, WorkspaceBuildJobRepoError>;

  /**
   * Latest succeeded job (in the given registry) whose recorded compile-result
   * `metadata.planHash` matches. Keyed by hash, NOT repository:tag — the SDK names every create
   * with a fresh random tag, so the hash is the only stable identity an unchanged plan has.
   */
  readonly getLatestSucceededJobByPlanHash: (input: {
    readonly registryId: string;
    readonly planHash: string;
    readonly imageScope?: NativePublicationKey["scope"];
  }) => Effect.Effect<WorkspaceBuildJob | undefined, WorkspaceBuildJobRepoError>;

  readonly listLatestJobsByRunIds: (
    runIds: readonly string[],
  ) => Effect.Effect<ReadonlyMap<string, WorkspaceBuildJob>, WorkspaceBuildJobRepoError>;

  readonly listJobsByStatus: (
    status: WorkspaceBuildJobStatus,
    limit?: number,
  ) => Effect.Effect<Array<WorkspaceBuildJob>, WorkspaceBuildJobRepoError>;

  /**
   * Jobs a claim may take again: a claim whose lease lapsed, or a queued job available by `now`
   * (and, with `queuedBefore`, made available before it), with attempts left.
   */
  readonly listRecoverableJobs: (input: {
    readonly now: Date;
    readonly limit: number;
    readonly queuedBefore?: Date;
  }) => Effect.Effect<Array<WorkspaceBuildJob>, WorkspaceBuildJobRepoError>;

  /**
   * Every succeeded job that recorded a published digest, newest publish first. The image
   * retention sweep's view of what the store may hold: one row per publish, so a digest republished
   * under several jobs appears once per job.
   */
  readonly listPublishedImages: () => Effect.Effect<
    Array<PublishedWorkspaceImage>,
    WorkspaceBuildJobRepoError
  >;

  /** Drop the sealed secret env once the launch phase has settled; idempotent. */
  readonly clearSecretEnv: (id: string) => Effect.Effect<void, WorkspaceBuildJobRepoError>;
}

/**
 * Workspace build jobs as queued and read: a job queued, found by id, key, run or plan, the
 * jobs a recovery pass picks up, and the images published.
 */
export class WorkspaceBuildJobRepo extends Context.Service<
  WorkspaceBuildJobRepo,
  WorkspaceBuildJobRepoService
>()("@sealant/db/repositories/workspace-build-jobs/job/WorkspaceBuildJobRepo") {}
