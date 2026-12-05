import { Context, Effect, Schema } from "effect";

import { type HomeChange, type HomeState } from "../../credential-placements.js";
import {
  type WorkspaceCredentialHome,
  type WorkspaceCredentialPlacementLogin,
  type WorkspaceRuntimeInstance,
} from "../../schema.js";

export class CredentialPlacementRepoError extends Schema.TaggedError<CredentialPlacementRepoError>()(
  "CredentialPlacementRepoError",
  { message: Schema.String },
) {}

export interface CredentialPlacementHome {
  readonly runId: string;
  readonly home: string;
}

export interface CredentialPlacementTarget {
  readonly home: WorkspaceCredentialHome;
  readonly instance: WorkspaceRuntimeInstance;
}

export interface CredentialPlacementRepoService {
  readonly state: (
    home: CredentialPlacementHome,
    accountIds?: readonly string[],
  ) => Effect.Effect<HomeState, CredentialPlacementRepoError>;
  readonly transact: <A>(
    home: CredentialPlacementHome,
    accountIds: readonly string[],
    decide: (state: HomeState) => HomeChange<A>,
  ) => Effect.Effect<
    { readonly result: A; readonly state: HomeState },
    CredentialPlacementRepoError
  >;
  readonly homesHoldingSubscription: (
    accountId: string,
  ) => Effect.Effect<readonly CredentialPlacementTarget[], CredentialPlacementRepoError>;
  readonly homesWithRemovalWork: () => Effect.Effect<
    readonly CredentialPlacementTarget[],
    CredentialPlacementRepoError
  >;
  readonly recordLegacyCodexKey: (input: {
    readonly accountId: string;
    readonly revision: number;
    readonly login: Extract<WorkspaceCredentialPlacementLogin, { readonly kind: "api-key" }>;
  }) => Effect.Effect<void, CredentialPlacementRepoError>;
}

export class CredentialPlacementRepo extends Context.Service<
  CredentialPlacementRepo,
  CredentialPlacementRepoService
>()("@sealant/db/repositories/workspace-credential-placements/CredentialPlacementRepo") {}
