import { Context, Effect, Schema } from "effect";

import {
  type WorkspaceAttempt,
  type WorkspaceAttemptSnapshot,
  type WorkspaceAttemptStatus,
  type WorkspaceAttemptTriggerType,
} from "../../schema.js";

export interface CreateQueuedWorkspaceAttemptInput {
  readonly id: string;
  readonly ownerUserId: string;
  readonly repositoryId?: string;
  readonly repositoryProfileRevisionId?: string;
  readonly profileRevisionId?: string;
  readonly triggerType?: WorkspaceAttemptTriggerType;
  readonly triggerRef?: string;
  readonly requestedByUserId?: string;
  readonly retryOfRunId?: string;
  readonly queuedAt?: Date;
  /** The caller's immutable identity for the executor this attempt launches (see the column). */
  readonly launchId?: string;
  /**
   * The control scope the create named for this attempt's executor (see the column). An attempt
   * of any run already holding it fails the create with `WorkspaceControlScopeTakenError`.
   */
  readonly controlScope?: string;
}

export interface SetWorkspaceAttemptSnapshotInput {
  readonly runId: string;
  readonly specPayload: WorkspaceAttemptSnapshot["userSpecPayload"];
  readonly profileConfigSnapshot?: WorkspaceAttemptSnapshot["profileConfigSnapshot"];
  readonly repositoryProfileConfigSnapshot?: WorkspaceAttemptSnapshot["repositoryProfileConfigSnapshot"];
}

export interface MarkWorkspaceAttemptRunningInput {
  readonly id: string;
  readonly startedAt?: Date;
}

export interface MarkWorkspaceAttemptSucceededInput {
  readonly id: string;
  readonly finishedAt?: Date;
}

export interface MarkWorkspaceAttemptFailedInput {
  readonly id: string;
  readonly finishedAt?: Date;
}

export interface MarkWorkspaceAttemptCancelledInput {
  readonly id: string;
  readonly cancelReason: string;
  readonly finishedAt?: Date;
}

export interface ListWorkspaceAttemptsInput {
  readonly ownerUserId?: string;
  readonly repositoryId?: string;
  readonly statuses?: readonly WorkspaceAttemptStatus[];
  readonly limit?: number;
}

/** @deprecated Use WorkspaceAttemptRepoService instead. */
export type WorkspaceAttemptRepository = WorkspaceAttemptRepoService;

export const workspaceAttemptRepoOperationSchema = Schema.Literals([
  "createQueuedAttempt",
  "getAttemptById",
  "getAttemptSnapshotByRunId",
  "listAttempts",
  "markAttemptCancelled",
  "markAttemptFailed",
  "markAttemptRunning",
  "markAttemptSucceeded",
  "setAttemptSnapshot",
]);

export class WorkspaceAttemptRepoInvariantError extends Schema.TaggedError<WorkspaceAttemptRepoInvariantError>()(
  "WorkspaceAttemptRepoInvariantError",
  {
    operation: workspaceAttemptRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class WorkspaceAttemptRepoUnexpectedError extends Schema.TaggedError<WorkspaceAttemptRepoUnexpectedError>()(
  "WorkspaceAttemptRepoUnexpectedError",
  {
    operation: workspaceAttemptRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/** Another executor already holds the control scope a create named: two never share one. */
export class WorkspaceControlScopeTakenError extends Schema.TaggedError<WorkspaceControlScopeTakenError>()(
  "WorkspaceControlScopeTakenError",
  { controlScope: Schema.String },
) {}

export const workspaceAttemptRepoErrorSchema = Schema.Union([
  WorkspaceAttemptRepoInvariantError,
  WorkspaceAttemptRepoUnexpectedError,
  WorkspaceControlScopeTakenError,
]);

export type WorkspaceAttemptRepoError = typeof workspaceAttemptRepoErrorSchema.Type;

export interface WorkspaceAttemptRepoService {
  readonly createQueuedAttempt: (
    input: CreateQueuedWorkspaceAttemptInput,
  ) => Effect.Effect<WorkspaceAttempt, WorkspaceAttemptRepoError>;
  readonly getAttemptById: (
    id: string,
  ) => Effect.Effect<WorkspaceAttempt | undefined, WorkspaceAttemptRepoError>;
  readonly getAttemptSnapshotByRunId: (
    runId: string,
  ) => Effect.Effect<WorkspaceAttemptSnapshot | undefined, WorkspaceAttemptRepoError>;
  readonly setAttemptSnapshot: (
    input: SetWorkspaceAttemptSnapshotInput,
  ) => Effect.Effect<WorkspaceAttemptSnapshot, WorkspaceAttemptRepoError>;
  readonly markAttemptRunning: (
    input: MarkWorkspaceAttemptRunningInput,
  ) => Effect.Effect<WorkspaceAttempt | null, WorkspaceAttemptRepoError>;
  readonly markAttemptSucceeded: (
    input: MarkWorkspaceAttemptSucceededInput,
  ) => Effect.Effect<WorkspaceAttempt | null, WorkspaceAttemptRepoError>;
  readonly markAttemptFailed: (
    input: MarkWorkspaceAttemptFailedInput,
  ) => Effect.Effect<WorkspaceAttempt | null, WorkspaceAttemptRepoError>;
  readonly markAttemptCancelled: (
    input: MarkWorkspaceAttemptCancelledInput,
  ) => Effect.Effect<WorkspaceAttempt | null, WorkspaceAttemptRepoError>;
  readonly listAttempts: (
    input?: ListWorkspaceAttemptsInput,
  ) => Effect.Effect<readonly WorkspaceAttempt[], WorkspaceAttemptRepoError>;
}

export class WorkspaceAttemptRepo extends Context.Service<
  WorkspaceAttemptRepo,
  WorkspaceAttemptRepoService
>()("@sealant/db/repositories/workspace-attempts/WorkspaceAttemptRepo") {}
