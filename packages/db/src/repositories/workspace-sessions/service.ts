import { Context, Effect, Schema } from "effect";

import {
  type WorkspaceSession,
  type WorkspaceSessionMode,
  type WorkspaceSessionStatus,
} from "../../schema.js";

export interface CreateWorkspaceSessionInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly ownerUserId: string;
  /** Only `argv[0]` is stored; the arguments' count and lengths stand in for the rest. */
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly cols: number;
  readonly rows: number;
  readonly mode?: WorkspaceSessionMode;
  readonly metadata?: Record<string, unknown>;
}

export interface MarkSessionRunningInput {
  readonly id: string;
  readonly daemonSessionId: string;
  readonly daemonProcessId: string;
}

export interface MarkSessionEndedInput {
  readonly id: string;
  readonly status: Extract<WorkspaceSessionStatus, "exited" | "failed">;
  readonly exitCode?: number;
  readonly exitSignal?: number;
  readonly errorMessage?: string;
}

export interface UpdateSessionSizeInput {
  readonly id: string;
  readonly cols: number;
  readonly rows: number;
}

export interface ListWorkspaceSessionsInput {
  readonly workspaceId?: string;
  readonly runId?: string;
  readonly ownerUserId?: string;
  readonly statuses?: readonly WorkspaceSessionStatus[];
  readonly limit?: number;
}

export const workspaceSessionRepoOperationSchema = Schema.Literals([
  "createSession",
  "getSessionById",
  "listSessions",
  "markSessionRunning",
  "markSessionEnded",
  "updateSessionSize",
]);

export class WorkspaceSessionRepoInvariantError extends Schema.TaggedError<WorkspaceSessionRepoInvariantError>()(
  "WorkspaceSessionRepoInvariantError",
  {
    operation: workspaceSessionRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class WorkspaceSessionRepoUnexpectedError extends Schema.TaggedError<WorkspaceSessionRepoUnexpectedError>()(
  "WorkspaceSessionRepoUnexpectedError",
  {
    operation: workspaceSessionRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const workspaceSessionRepoErrorSchema = Schema.Union([
  WorkspaceSessionRepoInvariantError,
  WorkspaceSessionRepoUnexpectedError,
]);

export type WorkspaceSessionRepoError = typeof workspaceSessionRepoErrorSchema.Type;

export interface WorkspaceSessionRepoService {
  readonly createSession: (
    input: CreateWorkspaceSessionInput,
  ) => Effect.Effect<WorkspaceSession, WorkspaceSessionRepoError>;
  readonly getSessionById: (
    id: string,
  ) => Effect.Effect<WorkspaceSession | undefined, WorkspaceSessionRepoError>;
  readonly listSessions: (
    input?: ListWorkspaceSessionsInput,
  ) => Effect.Effect<readonly WorkspaceSession[], WorkspaceSessionRepoError>;
  readonly markSessionRunning: (
    input: MarkSessionRunningInput,
  ) => Effect.Effect<WorkspaceSession | null, WorkspaceSessionRepoError>;
  /** Ends a session that has not ended (starting or running); `null` for one that has. */
  readonly markSessionEnded: (
    input: MarkSessionEndedInput,
  ) => Effect.Effect<WorkspaceSession | null, WorkspaceSessionRepoError>;
  readonly updateSessionSize: (
    input: UpdateSessionSizeInput,
  ) => Effect.Effect<WorkspaceSession | null, WorkspaceSessionRepoError>;
}

export class WorkspaceSessionRepo extends Context.Service<
  WorkspaceSessionRepo,
  WorkspaceSessionRepoService
>()("@sealant/db/repositories/workspace-sessions/WorkspaceSessionRepo") {}
