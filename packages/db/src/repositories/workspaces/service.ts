import { Context, Effect, Schema } from "effect";

import {
  type Workspace,
  type WorkspaceRunLink,
  type WorkspaceRunLinkRelation,
  type WorkspaceStatus,
} from "../../schema.js";

export interface CreateWorkspaceInput {
  readonly id: string;
  readonly name: string;
  readonly ownerUserId: string;
  readonly repositoryId?: string;
  readonly repositoryProfileRevisionId?: string;
  readonly profileRevisionId?: string;
  readonly requestedByUserId?: string;
  readonly status?: WorkspaceStatus;
  readonly expiresAt?: Date;
  /** The caller's idempotency key for this create; unique per owner. */
  readonly idempotencyKey?: string;
  /** The Linux user the SSH gateway runs this workspace's sessions as; absent: root. */
  readonly sshUser?: string;
}

export interface ListWorkspacesInput {
  readonly ownerUserId?: string;
  readonly repositoryId?: string;
  readonly statuses?: readonly WorkspaceStatus[];
  readonly limit?: number;
}

export interface SetWorkspaceStatusInput {
  readonly id: string;
  readonly status: WorkspaceStatus;
  /**
   * Write only while this is still the workspace's latest attempt: a write for an attempt a
   * restart has since replaced changes nothing (checked in the same statement as the write).
   */
  readonly ifLatestRunId?: string;
  /** Write only while the workspace is in one of these statuses. */
  readonly ifStatusIn?: readonly WorkspaceStatus[];
}

export interface SetWorkspaceBindsInput {
  readonly id: string;
  readonly binds: readonly { readonly mountPath: string; readonly subpath: string }[];
}

export interface SetWorkspaceNameInput {
  readonly id: string;
  readonly name: string;
}

export interface SetWorkspaceSshUserInput {
  readonly id: string;
  /** `null`: the gateway runs the workspace's sessions as root. */
  readonly sshUser: string | null;
}

export interface SetWorkspaceExpiryInput {
  readonly id: string;
  /** `null` clears the TTL (never expires). */
  readonly expiresAt: Date | null;
}

export interface LinkWorkspaceAttemptInput {
  readonly workspaceId: string;
  readonly attemptId: string;
  readonly relation?: WorkspaceRunLinkRelation;
  readonly linkedAt?: Date;
}

/** @deprecated Use WorkspaceRepoService instead. */
export type WorkspaceRepository = WorkspaceRepoService;

// Keep operation names constrained so all repo failures include consistent metadata.
export const workspaceRepoOperationSchema = Schema.Literals([
  "createWorkspace",
  "getWorkspaceByAttemptId",
  "getWorkspaceById",
  "getWorkspaceByIdempotencyKey",
  "linkWorkspaceAttempt",
  "listWorkspaceAttemptLinks",
  "listWorkspaces",
  "setWorkspaceExpiry",
  "setWorkspaceName",
  "setWorkspaceBinds",
  "setWorkspaceSshUser",
  "setWorkspaceStatus",
]);

// Invariant errors represent expected domain/consistency violations
// (for example, an insert/update path that should return a row but did not).
export class WorkspaceRepoInvariantError extends Schema.TaggedError<WorkspaceRepoInvariantError>()(
  "WorkspaceRepoInvariantError",
  {
    operation: workspaceRepoOperationSchema,
    message: Schema.String,
  },
) {}

// Unexpected errors wrap unknown defects from infra/driver boundaries
// so callers can still pattern-match on a typed repo error channel.
export class WorkspaceRepoUnexpectedError extends Schema.TaggedError<WorkspaceRepoUnexpectedError>()(
  "WorkspaceRepoUnexpectedError",
  {
    operation: workspaceRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const workspaceRepoErrorSchema = Schema.Union([
  WorkspaceRepoInvariantError,
  WorkspaceRepoUnexpectedError,
]);

export type WorkspaceRepoError = typeof workspaceRepoErrorSchema.Type;

/**
 * A new workspace was refused by a unique index: another workspace of the owner already holds its
 * idempotency key (or its id).
 */
export class WorkspaceUniqueViolationError extends Schema.TaggedError<WorkspaceUniqueViolationError>()(
  "WorkspaceUniqueViolationError",
  { message: Schema.String },
) {}

/** A new workspace names a row that does not exist: its owner, requester or repository. */
export class WorkspaceForeignKeyViolationError extends Schema.TaggedError<WorkspaceForeignKeyViolationError>()(
  "WorkspaceForeignKeyViolationError",
  { message: Schema.String },
) {}

export interface WorkspaceRepoService {
  /** Inserts a new workspace row and returns the created workspace. */
  readonly createWorkspace: (
    input: CreateWorkspaceInput,
  ) => Effect.Effect<
    Workspace,
    WorkspaceRepoError | WorkspaceUniqueViolationError | WorkspaceForeignKeyViolationError
  >;

  /** Finds a workspace by linked attempt/run id. Returns undefined when no link exists. */
  readonly getWorkspaceByAttemptId: (
    attemptId: string,
  ) => Effect.Effect<Workspace | undefined, WorkspaceRepoError>;

  /** Finds a workspace by id. Returns undefined when not found. */
  readonly getWorkspaceById: (
    id: string,
  ) => Effect.Effect<Workspace | undefined, WorkspaceRepoError>;

  /** The owner's workspace created with `idempotencyKey`; undefined when there is none. */
  readonly getWorkspaceByIdempotencyKey: (input: {
    readonly ownerUserId: string;
    readonly idempotencyKey: string;
  }) => Effect.Effect<Workspace | undefined, WorkspaceRepoError>;

  /** Upserts the workspace-attempt link and updates latestRunId on the workspace row. */
  readonly linkWorkspaceAttempt: (
    input: LinkWorkspaceAttemptInput,
  ) => Effect.Effect<WorkspaceRunLink, WorkspaceRepoError>;

  /** Lists workspaces newest-first with optional owner, repository, and status filters. */
  readonly listWorkspaces: (
    input?: ListWorkspacesInput,
  ) => Effect.Effect<readonly Workspace[], WorkspaceRepoError>;

  /** Lists links for a workspace newest-first, bounded by the optional limit. */
  readonly listWorkspaceAttemptLinks: (
    workspaceId: string,
    limit?: number,
  ) => Effect.Effect<readonly WorkspaceRunLink[], WorkspaceRepoError>;

  /** Updates workspace name and returns the updated row, or null when not found. */
  readonly setWorkspaceName: (
    input: SetWorkspaceNameInput,
  ) => Effect.Effect<Workspace | null, WorkspaceRepoError>;

  /** Replaces the workspace's live bindings. Returns the updated row, or null when not found. */
  readonly setWorkspaceBinds: (
    input: SetWorkspaceBindsInput,
  ) => Effect.Effect<Workspace | null, WorkspaceRepoError>;

  /** Sets (or clears, with null) the SSH user. Returns the updated row, or null when not found. */
  readonly setWorkspaceSshUser: (
    input: SetWorkspaceSshUserInput,
  ) => Effect.Effect<Workspace | null, WorkspaceRepoError>;

  /** Sets (or clears, with null) the workspace TTL. Returns the updated row, or null when not found. */
  readonly setWorkspaceExpiry: (
    input: SetWorkspaceExpiryInput,
  ) => Effect.Effect<Workspace | null, WorkspaceRepoError>;

  /**
   * Updates workspace status and returns the updated row, or null when not found or when a guard
   * (`ifLatestRunId`, `ifStatusIn`) did not hold.
   */
  readonly setWorkspaceStatus: (
    input: SetWorkspaceStatusInput,
  ) => Effect.Effect<Workspace | null, WorkspaceRepoError>;
}

export class WorkspaceRepo extends Context.Service<WorkspaceRepo, WorkspaceRepoService>()(
  "@sealant/db/repositories/workspaces/WorkspaceRepo",
) {}
