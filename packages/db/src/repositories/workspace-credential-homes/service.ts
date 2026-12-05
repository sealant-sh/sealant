import { Context, Effect, Schema } from "effect";

import { type WorkspaceCredentialHome } from "../../schema/workspace-build-jobs.js";

export class WorkspaceCredentialHomeRepoError extends Schema.TaggedError<WorkspaceCredentialHomeRepoError>()(
  "WorkspaceCredentialHomeRepoError",
  {
    operation: Schema.String,
    message: Schema.String,
    cause: Schema.Unknown,
  },
) {}

/**
 * Another write into the same home held it past the wait (`lock_timeout`): nothing was done, and
 * trying again is safe.
 */
export class WorkspaceCredentialHomeBusyError extends Schema.TaggedError<WorkspaceCredentialHomeBusyError>()(
  "WorkspaceCredentialHomeBusyError",
  {
    message: Schema.String,
  },
) {}

/** What a locked write leaves in the row once its effect succeeds. */
export type WorkspaceCredentialHomeOutcome =
  /** Nothing changes (a refusal, or a push that wrote over what is recorded). */
  | { readonly kind: "keep" }
  | {
      readonly kind: "hold";
      readonly onBehalfOfUserId: string;
      /** The hold's generation: new when the home held nothing, the held one otherwise. */
      readonly generation: string;
    }
  /** The home is released: the row is deleted. */
  | { readonly kind: "release" };

export interface WorkspaceCredentialHomeRepoService {
  readonly withLockedHome: <A, E, R>(
    input: { readonly runId: string; readonly home: string },
    use: (
      held: WorkspaceCredentialHome | undefined,
      nextFence: Effect.Effect<string, WorkspaceCredentialHomeRepoError>,
    ) => Effect.Effect<
      { readonly result: A; readonly outcome: WorkspaceCredentialHomeOutcome },
      E,
      R
    >,
  ) => Effect.Effect<A, E | WorkspaceCredentialHomeRepoError | WorkspaceCredentialHomeBusyError, R>;
  /** Every home of one instance, oldest first. */
  readonly listByRunId: (
    runId: string,
  ) => Effect.Effect<readonly WorkspaceCredentialHome[], WorkspaceCredentialHomeRepoError>;
}

export class WorkspaceCredentialHomeRepo extends Context.Service<
  WorkspaceCredentialHomeRepo,
  WorkspaceCredentialHomeRepoService
>()("@sealant/db/repositories/workspace-credential-homes/WorkspaceCredentialHomeRepo") {}
