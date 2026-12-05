import { Context, type Effect } from "effect";

import type { ConnectedAccount } from "../../../schema.js";
import type {
  ConnectedAccountRepoError,
  ReplaceConnectedAccountPayloadInput,
  UpdateConnectedAccountSyncStateInput,
} from "../shared.js";

export interface ConnectedAccountSyncRepoService {
  /**
   * A write that names `kind` derives it from the payload, so it clears `kindUnchecked`; one that
   * stores an API key stamps `apiKeyConnectedAt` the first time, and nothing clears it.
   */
  readonly replacePayload: (
    input: ReplaceConnectedAccountPayloadInput,
  ) => Effect.Effect<ConnectedAccount | undefined, ConnectedAccountRepoError>;

  /** Bookkeeping after launches, sync-backs and sweeps (last_used_at, last_synced_at, metadata keys). */
  readonly updateSyncState: (
    input: UpdateConnectedAccountSyncStateInput,
  ) => Effect.Effect<ConnectedAccount | undefined, ConnectedAccountRepoError>;

  /** 401 feedback: mark the credential invalid so surfaces prompt a re-auth. */
  readonly markInvalid: (input: {
    readonly id: string;
    readonly revision?: number;
  }) => Effect.Effect<ConnectedAccount | undefined, ConnectedAccountRepoError>;

  /**
   * One refresh per login at a time, across every worker (docs/connected-accounts-design.md §6a).
   * The account as it stands once this caller holds the claim until `until` (no claim was held, or
   * the one held has lapsed); `undefined` when another holds it or the account is archived. A
   * refresher works from this row alone: one read before the claim may hold a refresh token another
   * refresher or a reconnect has since spent. A crashed pass's claim lapses on its own.
   */
  readonly claimRefresh: (input: {
    readonly id: string;
    readonly until: Date;
    readonly now: Date;
  }) => Effect.Effect<ConnectedAccount | undefined, ConnectedAccountRepoError>;

  /**
   * Give the claim back once the refresh (and its push) ended, whichever way. Only the claim this
   * refresher took, named by the `refreshClaimedUntil` `claimRefresh` answered: one that stalled
   * past its lease leaves the claim another refresher has taken since.
   */
  readonly releaseRefresh: (input: {
    readonly id: string;
    readonly claimedUntil: Date;
  }) => Effect.Effect<void, ConnectedAccountRepoError>;
}

/**
 * A connected account's credential as it changes: a new payload, the bookkeeping after it is
 * used, a credential found invalid, and the one refresh at a time.
 */
export class ConnectedAccountSyncRepo extends Context.Service<
  ConnectedAccountSyncRepo,
  ConnectedAccountSyncRepoService
>()("@sealant/db/repositories/connected-accounts/sync/ConnectedAccountSyncRepo") {}
