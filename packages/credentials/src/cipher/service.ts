import { Context, Effect, Schema } from "effect";

/*
Encryption at rest for connected-account credentials (design doc §4). AES-256-GCM via
node:crypto; the 32-byte key comes from SEALANT_CREDENTIALS_KEY (base64), generated once per
install. Sealed format: `v1.<keyId>.<iv b64url>.<authTag b64url>.<ciphertext b64url>` — the
version prefix + persisted `encryption_key_id` leave room for key rotation.
*/

export const SEALED_CREDENTIAL_VERSION = "v1";

const credentialCipherOperationSchema = Schema.Literals(["configure", "encrypt", "decrypt"]);

export type CredentialCipherOperation = typeof credentialCipherOperationSchema.Type;

export class CredentialCipherError extends Schema.TaggedError<CredentialCipherError>()(
  "CredentialCipherError",
  {
    operation: credentialCipherOperationSchema,
    message: Schema.String,
  },
) {}

export interface CredentialCipherOptions {
  /** Base64 encoding of exactly 32 random bytes (SEALANT_CREDENTIALS_KEY). */
  readonly key: string;
  /** Persisted alongside sealed payloads as `encryption_key_id`; defaults to "k1". */
  readonly keyId?: string;
}

export interface SealedCredential {
  readonly sealed: string;
  readonly keyId: string;
}

export interface CredentialCipherService {
  readonly encrypt: (plaintext: string) => Effect.Effect<SealedCredential, CredentialCipherError>;
  readonly decrypt: (sealed: string) => Effect.Effect<string, CredentialCipherError>;
}

export class CredentialCipher extends Context.Service<CredentialCipher, CredentialCipherService>()(
  "@sealant/credentials/cipher/CredentialCipher",
) {}

export class CredentialCipherConfig extends Context.Service<
  CredentialCipherConfig,
  CredentialCipherOptions
>()("@sealant/credentials/cipher/CredentialCipherConfig") {}
