import { Context, Effect, Schema } from "effect";

import { type WorkspaceCreateReservation } from "../../schema.js";

export const operationSchema = Schema.Literals(["reserve", "markCreated", "cancel", "get"]);

export class WorkspaceCreateReservationRepoUnexpectedError extends Schema.TaggedError<WorkspaceCreateReservationRepoUnexpectedError>()(
  "WorkspaceCreateReservationRepoUnexpectedError",
  {
    operation: operationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type WorkspaceCreateReservationRepoError = WorkspaceCreateReservationRepoUnexpectedError;

export interface WorkspaceCreateReservationKey {
  readonly ownerUserId: string;
  readonly idempotencyKey: string;
}

/**
 * The durable record of an idempotent create (`workspace_create_reservations`). A create with a
 * key reserves it (`pending`) before anything else, and commits it (`created`) in the same
 * transaction as the workspace, its attempt and its launch job. The owner can cancel a key
 * (`cancelled`) so a create with it — a delayed original request included — never commits.
 * Both transitions are fenced on `pending` (or an absent row): exactly one wins.
 */
export interface WorkspaceCreateReservationRepoService {
  /** Reserve the key (`pending`) unless a record exists; returns the record as it now stands. */
  readonly reserve: (
    input: WorkspaceCreateReservationKey & { readonly launchId?: string },
  ) => Effect.Effect<WorkspaceCreateReservation, WorkspaceCreateReservationRepoError>;
  /**
   * `pending` → `created` for `workspaceId`. `false` when the key is no longer pending (it was
   * cancelled, or another create committed it): the caller's transaction must not commit.
   */
  readonly markCreated: (
    input: WorkspaceCreateReservationKey & { readonly workspaceId: string },
  ) => Effect.Effect<boolean, WorkspaceCreateReservationRepoError>;
  /**
   * Cancel the key: a `pending` (or absent) record becomes `cancelled`, for good; a `created` one
   * stays created. Returns the record as it now stands.
   */
  readonly cancel: (
    input: WorkspaceCreateReservationKey,
  ) => Effect.Effect<WorkspaceCreateReservation, WorkspaceCreateReservationRepoError>;
  readonly get: (
    input: WorkspaceCreateReservationKey,
  ) => Effect.Effect<WorkspaceCreateReservation | undefined, WorkspaceCreateReservationRepoError>;
}

export class WorkspaceCreateReservationRepo extends Context.Service<
  WorkspaceCreateReservationRepo,
  WorkspaceCreateReservationRepoService
>()("@sealant/db/repositories/workspace-create-reservations/WorkspaceCreateReservationRepo") {}
