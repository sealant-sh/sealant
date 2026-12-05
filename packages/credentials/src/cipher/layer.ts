import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Effect, Layer } from "effect";
import { CredentialCipher, CredentialCipherConfig, CredentialCipherError, type CredentialCipherOperation, type CredentialCipherOptions, type CredentialCipherService, SEALED_CREDENTIAL_VERSION } from "./service.js";


// ---------------------------------------------------------------------------
// Live implementation
// ---------------------------------------------------------------------------

const defaultKeyId = "k1";

const ivByteLength = 12;

const authTagByteLength = 16;

const mapCredentialCipherError = (
  operation: CredentialCipherOperation,
  cause: unknown,
): CredentialCipherError => {
  if (cause instanceof CredentialCipherError) {
    return cause;
  }

  // Effect.try wraps thrown errors; surface a CredentialCipherError thrown inside the thunk.
  if (cause instanceof Error && cause.cause instanceof CredentialCipherError) {
    return cause.cause;
  }

  return new CredentialCipherError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
  });
};

const withCredentialCipherError = <A, E>(
  operation: CredentialCipherOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, CredentialCipherError> => {
  return effect.pipe(Effect.mapError((cause) => mapCredentialCipherError(operation, cause)));
};

interface ParsedSealedCredential {
  readonly iv: Buffer;
  readonly authTag: Buffer;
  readonly ciphertext: Buffer;
}

const parseSealedCredential = (sealed: string, expectedKeyId: string): ParsedSealedCredential => {
  const segments = sealed.split(".");
  const [version, keyId, ivSegment, authTagSegment, ciphertextSegment] = segments;

  if (
    segments.length !== 5 ||
    version === undefined ||
    keyId === undefined ||
    ivSegment === undefined ||
    authTagSegment === undefined ||
    ciphertextSegment === undefined ||
    ciphertextSegment.length === 0
  ) {
    throw new CredentialCipherError({
      operation: "decrypt",
      message:
        "Sealed credential must have the format v1.<keyId>.<iv>.<authTag>.<ciphertext> (base64url segments).",
    });
  }

  if (version !== SEALED_CREDENTIAL_VERSION) {
    throw new CredentialCipherError({
      operation: "decrypt",
      message: `Unsupported sealed credential version "${version}" (expected "${SEALED_CREDENTIAL_VERSION}").`,
    });
  }

  if (keyId !== expectedKeyId) {
    throw new CredentialCipherError({
      operation: "decrypt",
      message: `Sealed credential key id "${keyId}" does not match the configured key id "${expectedKeyId}".`,
    });
  }

  const iv = Buffer.from(ivSegment, "base64url");
  const authTag = Buffer.from(authTagSegment, "base64url");

  if (iv.byteLength !== ivByteLength || authTag.byteLength !== authTagByteLength) {
    throw new CredentialCipherError({
      operation: "decrypt",
      message: "Sealed credential IV or auth tag has an invalid length.",
    });
  }

  return { iv, authTag, ciphertext: Buffer.from(ciphertextSegment, "base64url") };
};

const makeCredentialCipher = (key: Buffer, keyId: string): CredentialCipherService => {
  return {
    encrypt: (plaintext) =>
      withCredentialCipherError(
        "encrypt",
        Effect.try(() => {
          const iv = randomBytes(ivByteLength);
          const cipher = createCipheriv("aes-256-gcm", key, iv);
          const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
          const authTag = cipher.getAuthTag();
          const sealed = [
            SEALED_CREDENTIAL_VERSION,
            keyId,
            iv.toString("base64url"),
            authTag.toString("base64url"),
            ciphertext.toString("base64url"),
          ].join(".");

          return { sealed, keyId };
        }),
      ),

    decrypt: (sealed) =>
      withCredentialCipherError(
        "decrypt",
        Effect.try(() => {
          const parsed = parseSealedCredential(sealed, keyId);
          const decipher = createDecipheriv("aes-256-gcm", key, parsed.iv);

          decipher.setAuthTag(parsed.authTag);

          try {
            return Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]).toString(
              "utf8",
            );
          } catch {
            // GCM authentication failed. The keyId matched but the actual key bytes did not (or the
            // ciphertext was tampered). The most common cause in a self-host is SEALANT_CREDENTIALS_KEY
            // differing between the process that sealed this (the API) and this one (the worker).
            throw new CredentialCipherError({
              operation: "decrypt",
              message:
                "Failed to authenticate the sealed credential. The SEALANT_CREDENTIALS_KEY used to decrypt does not match the one it was encrypted with (verify the API and worker share the same key), or the stored value was corrupted.",
            });
          }
        }),
      ),
  };
};

export const make: Effect.Effect<CredentialCipher["Service"], CredentialCipherError, CredentialCipherConfig> = Effect.gen(function* () {
    const options = yield* CredentialCipherConfig;
    const key = Buffer.from(options.key, "base64");

    if (key.byteLength !== 32) {
      return yield* new CredentialCipherError({
        operation: "configure",
        message: "Credential cipher key must be base64 that decodes to exactly 32 bytes.",
      });
    }

    // Thirty-two zero bytes is a key anyone can write down, not a random one.
    if (key.every((byte) => byte === 0)) {
      return yield* new CredentialCipherError({
        operation: "configure",
        message: "Credential cipher key must be random bytes, not all zero.",
      });
    }

    return makeCredentialCipher(key, options.keyId ?? defaultKeyId);
  });

export const layer: Layer.Layer<CredentialCipher, CredentialCipherError, CredentialCipherConfig> = Layer.effect(CredentialCipher, make);

const credentialsKeyMissing = new CredentialCipherError({
  operation: "configure",
  message: "SEALANT_CREDENTIALS_KEY is not configured, so nothing can be sealed or opened.",
});

/**
 * The cipher of an install with no `SEALANT_CREDENTIALS_KEY`: every `encrypt` and `decrypt` fails
 * with operation `"configure"`, so nothing is sealed under a key that is not the install's own.
 */
export const layerUnconfigured: Layer.Layer<CredentialCipher> = Layer.succeed(
  CredentialCipher,
  CredentialCipher.of({
    encrypt: () => Effect.fail(credentialsKeyMissing),
    decrypt: () => Effect.fail(credentialsKeyMissing),
  }),
);

/** `layer` over options the caller already holds, instead of a `CredentialCipherConfig` service. */
export const layerFromOptions: (
  options: CredentialCipherOptions,
) => Layer.Layer<CredentialCipher, CredentialCipherError> = (options) =>
  layer.pipe(Layer.provide(Layer.succeed(CredentialCipherConfig, options)));
