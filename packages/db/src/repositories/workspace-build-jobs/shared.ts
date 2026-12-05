/**
 * What the workspace build job repositories share: the job's inputs and errors and the error
 * mapping each statement runs through.
 */
import {
  parsePersistedWorkspacePublication,
  nativeImageScopeSchema,
  type WorkspacePublication,
  type NativePublicationKey,
  type NewWorkspace,
} from "@sealant/validators";
import { lt } from "drizzle-orm";
import { Effect, Schema } from "effect";

import {
  workspaceBuildJobs,
  type WorkspaceBuildJob,
  type WorkspaceBuildJobProgress,
} from "../../schema.js";

/** One succeeded publish, as the image retention sweep sees it. */
export interface PublishedWorkspaceImage {
  readonly jobId: string;
  readonly runId: string | null;
  readonly registryId: string;
  readonly publication: Exclude<WorkspacePublication, { kind: "boat-native" }>;
  readonly publishedAt: Date;
}

export interface EnqueueWorkspaceBuildJobInput {
  readonly id: string;
  readonly runId?: string;
  readonly registryId: string;
  readonly repository: string;
  readonly tag: string;
  readonly requestPayload: NewWorkspace;
  readonly imageScope?: NativePublicationKey["scope"];
  /** Sealed (encrypted) `secretEnv` JSON; cleared by `clearSecretEnv` after launch. */
  readonly secretEnvSealed?: string;
  readonly idempotencyKey?: string;
  readonly availableAt?: Date;
  readonly maxAttempts?: number;
}

export interface ClaimNextWorkspaceBuildJobInput {
  readonly workerId: string;
  readonly leaseDurationMs: number;
  readonly now?: Date;
}

export interface MarkWorkspaceBuildJobRunningInput {
  readonly id: string;
  readonly workerId: string;
  readonly leaseDurationMs: number;
  readonly now?: Date;
}

export interface ClaimWorkspaceBuildJobByIdInput {
  readonly id: string;
  readonly workerId: string;
  readonly leaseDurationMs: number;
  readonly now?: Date;
}

/**
 * The claim a worker holds on a job: who claimed it and which claim (each claim increments
 * `attemptCount`). A lease can expire under a slow build and another worker claim the job; the
 * claim is what tells the two apart.
 */
export interface WorkspaceBuildJobClaim {
  readonly workerId: string;
  readonly attemptCount: number;
}

export interface MarkWorkspaceBuildJobSucceededInput {
  readonly id: string;
  /**
   * The claim this success is made under. The write lands only while the job is still `running`
   * under exactly this claim, so a claimant whose lease expired and was taken over can never also
   * commit success and go on to launch the same run a second time (review 5 #1): its call answers
   * `null`.
   */
  readonly claim: WorkspaceBuildJobClaim;
  readonly builderId: string;
  readonly resultPayload?: NonNullable<WorkspaceBuildJob["resultPayload"]>;
  readonly publication?: WorkspacePublication;
  readonly publishedReference?: string;
  readonly publishedDigestReference?: string;
  readonly publishedDigest?: string;
  readonly finishedAt?: Date;
}

export interface RecordWorkspaceBuildJobProgressInput {
  readonly id: string;
  /** Fenced like success: written only while the job is `running` under exactly this claim. */
  readonly claim: WorkspaceBuildJobClaim;
  /** The build's progress; absent renews the lease alone (the build is alive, and quiet). */
  readonly progress?: WorkspaceBuildJobProgress;
  /**
   * The claim's lease is renewed by this much from now: a build that keeps moving keeps its
   * claim, however long it takes, and only a build that stops moving lets it lapse.
   */
  readonly leaseDurationMs: number;
  readonly now?: Date;
}

export interface MarkWorkspaceBuildJobFailedInput {
  readonly id: string;
  /**
   * The claim this failure is reported under, when a worker's build failed. Fenced like success:
   * the write lands only while the job is still `running` under exactly this claim, so a claimant
   * whose lease expired and was taken over never marks its successor's job failed (review 6 #8);
   * its call answers `null`. Absent (the API failing a job it never claimed): unfenced.
   */
  readonly claim?: WorkspaceBuildJobClaim;
  readonly errorMessage: string;
  readonly errorCode?: string;
  readonly finishedAt?: Date;
}

/** A stored job with its image scope and publication decoded; a row that does not decode fails. */
export const parseJob = (job: WorkspaceBuildJob) =>
  Effect.gen(function* () {
    const imageScope =
      job.imageScope == null
        ? null
        : yield* Schema.decodeUnknownEffect(nativeImageScopeSchema)(job.imageScope);
    // The publication is read from several of the row's columns at once, by a pure helper that
    // throws on a row it refuses.
    const publication = yield* Effect.try(() =>
      parsePersistedWorkspacePublication({
        ...job,
        evidence: job.resultPayload?.metadata ?? {},
      }),
    );
    return { ...job, imageScope, publication };
  });

export const requiredDate = (value: Date | undefined): Date => {
  return value ?? new Date();
};

export const workspaceBuildJobRepoOperationSchema = Schema.Literals([
  "claimJobById",
  "claimNextQueuedJob",
  "clearSecretEnv",
  "getJobById",
  "getJobByIdempotencyKey",
  "getLatestJobByRunId",
  "getLatestSucceededJobByPlanHash",
  "insertQueuedJob",
  "listJobsByStatus",
  "listRecoverableJobs",
  "listLatestJobsByRunIds",
  "listPublishedImages",
  "markJobFailed",
  "markJobRunning",
  "markJobSucceeded",
  "recordJobProgress",
  "cancelUnbuiltJob",
  "failExhaustedJobs",
]);

export class WorkspaceBuildJobRepoInvariantError extends Schema.TaggedError<WorkspaceBuildJobRepoInvariantError>()(
  "WorkspaceBuildJobRepoInvariantError",
  {
    operation: workspaceBuildJobRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class WorkspaceBuildJobRepoUnexpectedError extends Schema.TaggedError<WorkspaceBuildJobRepoUnexpectedError>()(
  "WorkspaceBuildJobRepoUnexpectedError",
  {
    operation: workspaceBuildJobRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const workspaceBuildJobRepoErrorSchema = Schema.Union([
  WorkspaceBuildJobRepoInvariantError,
  WorkspaceBuildJobRepoUnexpectedError,
]);

export type WorkspaceBuildJobRepoError = typeof workspaceBuildJobRepoErrorSchema.Type;

export type WorkspaceBuildJobRepoOperation = typeof workspaceBuildJobRepoOperationSchema.Type;

export const mapWorkspaceBuildJobRepoError = (
  operation: WorkspaceBuildJobRepoOperation,
  cause: unknown,
): WorkspaceBuildJobRepoError => {
  if (
    cause instanceof WorkspaceBuildJobRepoInvariantError ||
    cause instanceof WorkspaceBuildJobRepoUnexpectedError
  ) {
    return cause;
  }

  return new WorkspaceBuildJobRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

export const withWorkspaceBuildJobRepoError = <A, E>(
  operation: WorkspaceBuildJobRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, WorkspaceBuildJobRepoError> => {
  return effect.pipe(Effect.mapError((cause) => mapWorkspaceBuildJobRepoError(operation, cause)));
};

/** A job that may be claimed again: its claims so far are fewer than its `maxAttempts`. */
export const attemptsLeft = lt(workspaceBuildJobs.attemptCount, workspaceBuildJobs.maxAttempts);
