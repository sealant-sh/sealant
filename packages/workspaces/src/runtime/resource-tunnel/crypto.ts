import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { CredentialCipherService } from "@sealant/credentials";
import { StrictStruct } from "@sealant/validators/schema";
import { Effect, Redacted, Schema } from "effect";

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

/** Strict 32-byte non-zero base64-encoded WireGuard X25519 key (public or private). */
export const wireGuardKeySchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9+/]{43}=$/),
  Schema.makeFilter((value) => {
    const bytes = Buffer.from(value, "base64");
    return (
      (bytes.length === 32 &&
        bytes.some((byte) => byte !== 0) &&
        bytes.toString("base64") === value) ||
      "Invalid WireGuard X25519 key"
    );
  }),
);

/** Safe errors never include plaintext, ciphertext, or parser diagnostics. */
export class ResourceTunnelKeyError extends Schema.TaggedError<ResourceTunnelKeyError>()(
  "ResourceTunnelKeyError",
  { code: Schema.Literals(["keys-unavailable", "seal-context-mismatch"]) },
) {
  override get message(): string {
    return `Resource tunnel credentials: ${this.code}`;
  }
}

export interface WireGuardKeyPair {
  readonly publicKey: string;
  readonly privateKey: Redacted.Redacted;
}

const sealedPrivateKeysSchema = StrictStruct({
  gateway: wireGuardKeySchema,
  guest: wireGuardKeySchema,
});

/** Generates one fresh X25519 keypair with the private key immediately wrapped in `Redacted`. */
export const generateWireGuardKeyPair = (): WireGuardKeyPair => {
  const pair = generateKeyPairSync("x25519");
  return {
    publicKey: pair.publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("base64"),
    privateKey: Redacted.make(
      pair.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64"),
    ),
  };
};

/** Derives the base64 X25519 public key from a validated 32-byte WireGuard private key. */
export const deriveWireGuardPublicKey = (privateKey: Redacted.Redacted): string => {
  const rawKey = Schema.decodeUnknownSync(wireGuardKeySchema)(Redacted.value(privateKey));
  return createPublicKey(
    createPrivateKey({
      key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(rawKey, "base64")]),
      format: "der",
      type: "pkcs8",
    }),
  )
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
};

/**
 * Generates and seals a paired (gateway, peer) X25519 keypair bundle bound to `context` via
 * `CredentialCipher`. Returns both public keys, the `Redacted` private keys, and the ciphertext.
 */
export const sealTunnelKeyPairs = (input: {
  readonly cipher: CredentialCipherService;
  readonly context: unknown;
  readonly gateway: WireGuardKeyPair;
  readonly peer: WireGuardKeyPair;
}): Effect.Effect<string, ResourceTunnelKeyError> =>
  input.cipher
    .encrypt(
      JSON.stringify({
        context: input.context,
        keys: {
          gateway: Redacted.value(input.gateway.privateKey),
          guest: Redacted.value(input.peer.privateKey),
        },
      }),
    )
    .pipe(
      Effect.map((sealed) => sealed.sealed),
      Effect.mapError(() => new ResourceTunnelKeyError({ code: "keys-unavailable" })),
    );

/**
 * Decrypts and cryptographically verifies a sealed (gateway, peer) X25519 keypair bundle:
 * checks exact deep equality of `expectedContext` and derives each public key from its private key
 * so swapped ciphertext, altered public keys, or mismatched keypairs fail closed.
 */
export const unsealTunnelKeyPairs = (input: {
  readonly cipher: CredentialCipherService;
  readonly sealedKeys: string;
  readonly expectedContext: unknown;
  readonly expectedGatewayPublicKey: string;
  readonly expectedPeerPublicKey: string;
}): Effect.Effect<
  { readonly gateway: WireGuardKeyPair; readonly peer: WireGuardKeyPair },
  ResourceTunnelKeyError
> =>
  Effect.gen(function* () {
    const raw = yield* input.cipher
      .decrypt(input.sealedKeys)
      .pipe(Effect.mapError(() => new ResourceTunnelKeyError({ code: "keys-unavailable" })));
    return yield* Effect.try({
      try: () => {
        const opened = Schema.decodeUnknownSync(
          StrictStruct({ context: Schema.Unknown, keys: sealedPrivateKeysSchema }),
        )(JSON.parse(raw));
        const gatewayPrivate = Redacted.make(opened.keys.gateway);
        const peerPrivate = Redacted.make(opened.keys.guest);
        if (
          !isDeepStrictEqual(opened.context, input.expectedContext) ||
          deriveWireGuardPublicKey(gatewayPrivate) !== input.expectedGatewayPublicKey ||
          deriveWireGuardPublicKey(peerPrivate) !== input.expectedPeerPublicKey ||
          input.expectedGatewayPublicKey === input.expectedPeerPublicKey
        ) {
          throw new Error("seal context or key binding mismatch");
        }
        return {
          gateway: { publicKey: input.expectedGatewayPublicKey, privateKey: gatewayPrivate },
          peer: { publicKey: input.expectedPeerPublicKey, privateKey: peerPrivate },
        };
      },
      catch: () => new ResourceTunnelKeyError({ code: "seal-context-mismatch" }),
    });
  });
