import { Context, type Effect } from "effect";

import type { ProfileConnectedAccount } from "../../../schema.js";
import type {
  ConnectedAccountRepoError,
  SetProfileConnectedAccountBindingInput,
  ClearProfileConnectedAccountBindingInput,
  ProfileConnectedAccountBindingWithAccount,
} from "../shared.js";

export interface ConnectedAccountBindingRepoService {
  /** Upsert on the (profile_id, provider) pk — one account per provider per profile. */
  readonly setProfileBinding: (
    input: SetProfileConnectedAccountBindingInput,
  ) => Effect.Effect<ProfileConnectedAccount, ConnectedAccountRepoError>;

  /** Returns the removed binding, or undefined when none existed. */
  readonly clearProfileBinding: (
    input: ClearProfileConnectedAccountBindingInput,
  ) => Effect.Effect<ProfileConnectedAccount | undefined, ConnectedAccountRepoError>;

  readonly listProfileBindings: (
    profileId: string,
  ) => Effect.Effect<readonly ProfileConnectedAccount[], ConnectedAccountRepoError>;

  readonly listBindingsForAccount: (
    connectedAccountId: string,
  ) => Effect.Effect<readonly ProfileConnectedAccount[], ConnectedAccountRepoError>;

  readonly getBindingsForProfileWithAccounts: (
    profileId: string,
  ) => Effect.Effect<
    readonly ProfileConnectedAccountBindingWithAccount[],
    ConnectedAccountRepoError
  >;
}

/**
 * Which connected account a profile uses for each provider.
 */
export class ConnectedAccountBindingRepo extends Context.Service<
  ConnectedAccountBindingRepo,
  ConnectedAccountBindingRepoService
>()("@sealant/db/repositories/connected-accounts/binding/ConnectedAccountBindingRepo") {}
