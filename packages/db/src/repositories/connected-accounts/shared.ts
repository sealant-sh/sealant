/**
 * What the connected-account repositories share: their errors and the error mapping each
 * statement runs through.
 */
import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

import {
  connectedAccounts,
  type ConnectedAccount,
  type ConnectedAccountProvider,
  type ProfileConnectedAccount,
} from "../../schema.js";

/*
Connected provider accounts (Claude / Codex / GitHub credentials) and their profile bindings.
Rows store only sealed payloads (see @sealant/credentials); this repo never sees plaintext.
Deletion is a soft archive: profile_connected_accounts references connected_accounts.id without
cascade (archive handling is app-level), and the partial unique index frees (owner, provider,
name) for reconnects.
*/

const connectedAccountRepoOperationSchema = Schema.Literals([
  "createConnectedAccount",
  "getById",
  "getByOwnerProviderName",
  "listByOwner",
  "listByOwnerProvider",
  "listActiveByProviderKind",
  "listKindUnchecked",
  "hasApiKeyHistory",
  "withOwnerLock",
  "getDefault",
  "setDefault",
  "backfillDefaults",
  "replacePayload",
  "updateSyncState",
  "markInvalid",
  "claimRefresh",
  "releaseRefresh",
  "archiveAndClearDefault",
  "restore",
  "setProfileBinding",
  "clearProfileBinding",
  "listProfileBindings",
  "listBindingsForAccount",
  "getBindingsForProfileWithAccounts",
]);

export class ConnectedAccountRepoInvariantError extends Schema.TaggedError<ConnectedAccountRepoInvariantError>()(
  "ConnectedAccountRepoInvariantError",
  {
    operation: connectedAccountRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class ConnectedAccountRepoUnexpectedError extends Schema.TaggedError<ConnectedAccountRepoUnexpectedError>()(
  "ConnectedAccountRepoUnexpectedError",
  {
    operation: connectedAccountRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const connectedAccountRepoErrorSchema = Schema.Union([
  ConnectedAccountRepoInvariantError,
  ConnectedAccountRepoUnexpectedError,
]);

export type ConnectedAccountRepoError = typeof connectedAccountRepoErrorSchema.Type;

export type ConnectedAccountRepoOperation = typeof connectedAccountRepoOperationSchema.Type;

export const mapConnectedAccountRepoError = (
  operation: ConnectedAccountRepoOperation,
  cause: unknown,
): ConnectedAccountRepoError => {
  if (
    cause instanceof ConnectedAccountRepoInvariantError ||
    cause instanceof ConnectedAccountRepoUnexpectedError
  ) {
    return cause;
  }

  return new ConnectedAccountRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

export type ConnectedAccountWithDefault = ConnectedAccount & {
  readonly isDefault: boolean;
};

export const withDefaultFlag = (row: {
  readonly account: ConnectedAccount;
  readonly defaultAccountId: string | null;
}): ConnectedAccountWithDefault => ({
  ...row.account,
  isDefault: row.defaultAccountId !== null,
});

export const API_KEY_KIND = "api-key";

/** The credential revision once `payloadSha256` is stored: the same bytes keep it, new bytes move it on. */
export const revisionAfterStoring = (payloadSha256: string) =>
  sql`case when ${connectedAccounts.payloadSha256} = ${payloadSha256} then ${connectedAccounts.credentialRevision} else ${connectedAccounts.credentialRevision} + 1 end`;

export const withConnectedAccountRepoError = <A, E>(
  operation: ConnectedAccountRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, ConnectedAccountRepoError> => {
  return effect.pipe(Effect.mapError((cause) => mapConnectedAccountRepoError(operation, cause)));
};

export interface CreateConnectedAccountInput {
  readonly id: string;
  readonly ownerUserId: string;
  readonly provider: ConnectedAccountProvider;
  readonly name: string;
  /**
   * "oauth-token" | "credentials-json" (claude) | "auth-json" (codex) | "api-key" (claude, codex) |
   * "gh-cli-token" (github).
   */
  readonly kind: string;
  readonly encryptedPayload: string;
  readonly encryptionKeyId: string;
  readonly payloadSha256: string;
  readonly metadata: Record<string, unknown>;
}

export interface GetConnectedAccountByOwnerProviderNameInput {
  readonly ownerUserId: string;
  readonly provider: ConnectedAccountProvider;
  readonly name: string;
}

export interface ReplaceConnectedAccountPayloadInput {
  readonly id: string;
  /**
   * New payload kind when the replacement switched shapes (e.g. a claude reconnect pasting a
   * session credentials file over a setup-token row). Omitted -> the stored kind is kept.
   */
  readonly kind?: string;
  readonly encryptedPayload: string;
  readonly encryptionKeyId: string;
  readonly payloadSha256: string;
  readonly metadata: Record<string, unknown>;
  readonly expectedRevision?: number;
  /**
   * Keep the account's status as it is (an invalid one stays invalid), for a write that changes
   * how the same login is stored, not the login. Without it the account is active again.
   */
  readonly keepStatus?: boolean;
}

export interface ConnectedAccountDefaultInput {
  readonly ownerUserId: string;
  readonly provider: ConnectedAccountProvider;
}

export interface UpdateConnectedAccountSyncStateInput {
  readonly id: string;
  /**
   * Keys to set in the stored metadata, merged into it in one statement: every other key stays as
   * the row holds it at the write, never as the caller read it. A refresh, a sync-back or a
   * reconnect may have written `expiresAt` since.
   */
  readonly metadataPatch?: Record<string, unknown>;
  readonly lastSyncedAt?: Date;
  readonly lastUsedAt?: Date;
}

export interface ArchiveConnectedAccountInput {
  readonly id: string;
  readonly ownerUserId: string;
}

export interface RestoreConnectedAccountInput {
  readonly id: string;
  readonly ownerUserId: string;
  readonly name?: string;
}

export interface SetProfileConnectedAccountBindingInput {
  readonly profileId: string;
  readonly provider: ConnectedAccountProvider;
  readonly connectedAccountId: string;
}

export interface ClearProfileConnectedAccountBindingInput {
  readonly profileId: string;
  readonly provider: ConnectedAccountProvider;
}

export interface ProfileConnectedAccountBindingWithAccount {
  readonly binding: ProfileConnectedAccount;
  readonly account: ConnectedAccountWithDefault;
}
