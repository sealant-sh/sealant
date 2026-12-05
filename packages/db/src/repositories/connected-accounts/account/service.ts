import { Context, type Effect } from "effect";

import type { ConnectedAccount, ConnectedAccountProvider } from "../../../schema.js";
import type {
  ConnectedAccountRepoError,
  ConnectedAccountWithDefault,
  CreateConnectedAccountInput,
  GetConnectedAccountByOwnerProviderNameInput,
  ConnectedAccountDefaultInput,
  ArchiveConnectedAccountInput,
  RestoreConnectedAccountInput,
} from "../shared.js";

export interface ConnectedAccountRepoService {
  readonly createConnectedAccount: (
    input: CreateConnectedAccountInput,
  ) => Effect.Effect<ConnectedAccount, ConnectedAccountRepoError>;

  readonly getById: (
    id: string,
  ) => Effect.Effect<ConnectedAccountWithDefault | undefined, ConnectedAccountRepoError>;

  /** The single active (non-archived) account for an (owner, provider, name) triple. */
  readonly getByOwnerProviderName: (
    input: GetConnectedAccountByOwnerProviderNameInput,
  ) => Effect.Effect<ConnectedAccount | undefined, ConnectedAccountRepoError>;

  /** Non-archived accounts for one owner, newest first. */
  readonly listByOwner: (
    ownerUserId: string,
  ) => Effect.Effect<readonly ConnectedAccountWithDefault[], ConnectedAccountRepoError>;

  readonly listByOwnerProvider: (
    input: ConnectedAccountDefaultInput,
  ) => Effect.Effect<readonly ConnectedAccountWithDefault[], ConnectedAccountRepoError>;

  /** Whether any of the owner's accounts, archived ones included, ever stored an API key. */
  readonly hasApiKeyHistory: (
    ownerUserId: string,
  ) => Effect.Effect<boolean, ConnectedAccountRepoError>;

  /** Run `use` in one transaction that holds this owner's lock, so their account writes take turns. */
  readonly withOwnerLock: <A, E, R>(
    ownerUserId: string,
    use: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ConnectedAccountRepoError, R>;

  readonly getDefault: (
    input: ConnectedAccountDefaultInput,
  ) => Effect.Effect<ConnectedAccount | undefined, ConnectedAccountRepoError>;

  readonly setDefault: (
    input: ConnectedAccountDefaultInput & {
      readonly connectedAccountId: string;
    },
  ) => Effect.Effect<void, ConnectedAccountRepoError>;

  readonly backfillDefaults: Effect.Effect<number, ConnectedAccountRepoError>;

  /**
   * ACTIVE (non-archived, non-invalid) accounts across all owners for one (provider, kind) pair —
   * the keep-fresh sweeper's candidate set. `kind` is a cheap prefilter only; consumers still
   * dispatch on the decrypted payload SHAPE before acting.
   */
  readonly listActiveByProviderKind: (input: {
    readonly provider: ConnectedAccountProvider;
    readonly kind: string;
  }) => Effect.Effect<readonly ConnectedAccount[], ConnectedAccountRepoError>;

  /** The provider's accounts, any status, whose `kind` has not been checked against the payload. */
  readonly listKindUnchecked: (
    provider: ConnectedAccountProvider,
  ) => Effect.Effect<readonly ConnectedAccount[], ConnectedAccountRepoError>;

  readonly archiveAndClearDefault: (
    input: ArchiveConnectedAccountInput,
  ) => Effect.Effect<ConnectedAccount | undefined, ConnectedAccountRepoError>;

  /** Un-archive (same owner reconnecting the same account row). */
  readonly restore: (
    input: RestoreConnectedAccountInput,
  ) => Effect.Effect<ConnectedAccount | undefined, ConnectedAccountRepoError>;
}

/**
 * A person's connected accounts: creating, reading, archiving and restoring them, and the default
 * per provider.
 */
export class ConnectedAccountRepo extends Context.Service<
  ConnectedAccountRepo,
  ConnectedAccountRepoService
>()("@sealant/db/repositories/connected-accounts/account/ConnectedAccountRepo") {}
