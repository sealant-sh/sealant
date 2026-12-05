import { Context, Effect, Schema } from "effect";

import { type SshKey } from "../../schema.js";

/*
User SSH public keys (gateway client auth). The gateway resolves an offered key to its owner by
fingerprint; only active (archived_at IS NULL) keys authenticate. Deletion is a soft archive:
profile_ssh_key_bindings references ssh_keys.id without cascade, so hard deletes can fail.
*/

export const sshKeyRepoOperationSchema = Schema.Literals([
  "createSshKey",
  "findActiveSshKeyByFingerprint",
  "getSshKeyByOwnerAndFingerprint",
  "listSshKeysByOwner",
  "archiveSshKey",
  "restoreSshKey",
]);

export class SshKeyRepoInvariantError extends Schema.TaggedError<SshKeyRepoInvariantError>()(
  "SshKeyRepoInvariantError",
  {
    operation: sshKeyRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class SshKeyRepoUnexpectedError extends Schema.TaggedError<SshKeyRepoUnexpectedError>()(
  "SshKeyRepoUnexpectedError",
  {
    operation: sshKeyRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const sshKeyRepoErrorSchema = Schema.Union([
  SshKeyRepoInvariantError,
  SshKeyRepoUnexpectedError,
]);

export type SshKeyRepoError = typeof sshKeyRepoErrorSchema.Type;

export interface CreateSshKeyInput {
  readonly id: string;
  readonly ownerUserId: string;
  readonly name: string;
  /** Canonical `<algorithm> <base64>` line (comment stripped). */
  readonly publicKey: string;
  /** OpenSSH-format fingerprint `SHA256:<unpadded base64>`. */
  readonly fingerprint: string;
}

export interface SshKeyRepoService {
  readonly createSshKey: (input: CreateSshKeyInput) => Effect.Effect<SshKey, SshKeyRepoError>;
  /**
   * The single active key matching a fingerprint — across ALL owners; this is the gateway's
   * key -> principal resolution. Uniqueness is enforced by ssh_keys_fingerprint_active_idx.
   */
  readonly findActiveSshKeyByFingerprint: (
    fingerprint: string,
  ) => Effect.Effect<SshKey | undefined, SshKeyRepoError>;
  readonly getSshKeyByOwnerAndFingerprint: (input: {
    readonly ownerUserId: string;
    readonly fingerprint: string;
  }) => Effect.Effect<SshKey | undefined, SshKeyRepoError>;
  /** Active keys for one owner, newest first. */
  readonly listSshKeysByOwner: (
    ownerUserId: string,
  ) => Effect.Effect<readonly SshKey[], SshKeyRepoError>;
  /** Soft delete; returns undefined when no active key matched (wrong id or wrong owner). */
  readonly archiveSshKey: (input: {
    readonly id: string;
    readonly ownerUserId: string;
  }) => Effect.Effect<SshKey | undefined, SshKeyRepoError>;
  /** Un-archive a previously removed key (same owner re-registering the same fingerprint). */
  readonly restoreSshKey: (input: {
    readonly id: string;
    readonly ownerUserId: string;
    readonly name: string;
  }) => Effect.Effect<SshKey | undefined, SshKeyRepoError>;
}

export class SshKeyRepo extends Context.Service<SshKeyRepo, SshKeyRepoService>()(
  "@sealant/db/repositories/ssh-keys/SshKeyRepo",
) {}
