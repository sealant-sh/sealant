import { randomBytes } from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { sha256Hex } from "./cipher/digest.js";
import * as CredentialCipherLayer from "./cipher/layer.js";
import {
  CredentialCipher,
  CredentialCipherError,
  type CredentialCipherOptions,
  type CredentialCipherService,
} from "./cipher/service.js";

const keyA = randomBytes(32).toString("base64");
const keyB = randomBytes(32).toString("base64");

const withCipher = <A, E>(
  options: CredentialCipherOptions,
  use: (cipher: CredentialCipherService) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const cipher = yield* CredentialCipher;

    return yield* use(cipher);
  }).pipe(Effect.provide(CredentialCipherLayer.layerFromOptions(options)));

// Corrupt the ciphertext by one whole byte. The sealed form is `v1.<keyId>.<iv>.<authTag>.<ciphertext>`
// in base64url; flipping the final *character* was flaky because the last base64url character of a
// segment carries padding bits that decode to nothing, so about one run in sixteen changed no byte and
// the decrypt succeeded.
const tamperCiphertext = (sealed: string): string => {
  const segments = sealed.split(".");
  const ciphertext = Buffer.from(segments.at(-1) ?? "", "base64url");
  const tampered = Buffer.from(ciphertext);
  tampered[0] = (tampered[0] ?? 0) ^ 0xff;
  segments[segments.length - 1] = tampered.toString("base64url");

  return segments.join(".");
};

describe("CredentialCipher", () => {
  it.effect("round-trips plaintext through encrypt/decrypt", () =>
    Effect.gen(function* () {
      const plaintext = JSON.stringify({ token: "sk-ant-oat01-example" });
      const result = yield* withCipher({ key: keyA }, (cipher) =>
        Effect.gen(function* () {
          const sealed = yield* cipher.encrypt(plaintext);
          const decrypted = yield* cipher.decrypt(sealed.sealed);

          return { sealed, decrypted };
        }),
      );

      expect(result.decrypted).toBe(plaintext);
      expect(result.sealed.keyId).toBe("k1");
      expect(result.sealed.sealed.startsWith("v1.k1.")).toBe(true);
      expect(result.sealed.sealed.split(".")).toHaveLength(5);
    }),
  );

  it.effect("uses the configured key id", () =>
    Effect.gen(function* () {
      const sealed = yield* withCipher({ key: keyA, keyId: "k2" }, (cipher) =>
        cipher.encrypt("payload"),
      );

      expect(sealed.keyId).toBe("k2");
      expect(sealed.sealed.startsWith("v1.k2.")).toBe(true);
    }),
  );

  it.effect("produces distinct sealed strings for the same plaintext (random IV)", () =>
    Effect.gen(function* () {
      const [first, second] = yield* withCipher({ key: keyA }, (cipher) =>
        Effect.all([cipher.encrypt("same"), cipher.encrypt("same")]),
      );

      expect(first.sealed).not.toBe(second.sealed);
    }),
  );

  it.effect("detects ciphertext tampering", () =>
    Effect.gen(function* () {
      const error = yield* withCipher({ key: keyA }, (cipher) =>
        Effect.gen(function* () {
          const sealed = yield* cipher.encrypt("secret payload");

          return yield* cipher.decrypt(tamperCiphertext(sealed.sealed)).pipe(Effect.flip);
        }),
      );

      expect(error).toBeInstanceOf(CredentialCipherError);
      expect(error.operation).toBe("decrypt");
    }),
  );

  it.effect("fails to decrypt with a different key", () =>
    Effect.gen(function* () {
      const sealed = yield* withCipher({ key: keyA }, (cipher) => cipher.encrypt("secret payload"));
      const error = yield* withCipher({ key: keyB }, (cipher) =>
        cipher.decrypt(sealed.sealed).pipe(Effect.flip),
      );

      expect(error).toBeInstanceOf(CredentialCipherError);
      expect(error.operation).toBe("decrypt");
    }),
  );

  it.effect("rejects a sealed payload with a mismatched key id", () =>
    Effect.gen(function* () {
      const sealed = yield* withCipher({ key: keyA, keyId: "k1" }, (cipher) =>
        cipher.encrypt("secret payload"),
      );
      const error = yield* withCipher({ key: keyA, keyId: "k2" }, (cipher) =>
        cipher.decrypt(sealed.sealed).pipe(Effect.flip),
      );

      expect(error).toBeInstanceOf(CredentialCipherError);
      expect(error.message).toContain('key id "k1"');
    }),
  );

  it.effect("rejects malformed sealed strings", () =>
    Effect.gen(function* () {
      const error = yield* withCipher({ key: keyA }, (cipher) =>
        cipher.decrypt("not-a-sealed-credential").pipe(Effect.flip),
      );

      expect(error).toBeInstanceOf(CredentialCipherError);
      expect(error.message).toContain("v1.<keyId>.<iv>.<authTag>.<ciphertext>");
    }),
  );

  it.effect("fails layer construction when the key is not 32 bytes of base64", () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          withCipher({ key: Buffer.from("too short").toString("base64") }, (cipher) =>
            cipher.encrypt("payload"),
          ),
        ),
      ).toMatchObject({ message: expect.stringMatching(/32 bytes/) });
    }),
  );

  it.effect("fails layer construction when the key is 32 zero bytes", () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          withCipher({ key: Buffer.alloc(32).toString("base64") }, (cipher) =>
            cipher.encrypt("payload"),
          ),
        ),
      ).toMatchObject({ message: expect.stringMatching(/not all zero/) });
    }),
  );
});

describe("CredentialCipherLayer.layerUnconfigured", () => {
  it.effect("refuses to seal or open anything, as a configuration failure", () =>
    Effect.gen(function* () {
      const [encrypted, decrypted] = yield* Effect.gen(function* () {
        const cipher = yield* CredentialCipher;
        return yield* Effect.all([
          Effect.flip(cipher.encrypt("payload")),
          Effect.flip(cipher.decrypt("v1.k1.a.b.c")),
        ]);
      }).pipe(Effect.provide(CredentialCipherLayer.layerUnconfigured));

      for (const error of [encrypted, decrypted]) {
        expect(error).toBeInstanceOf(CredentialCipherError);
        expect(error).toMatchObject({
          operation: "configure",
          message: expect.stringContaining("SEALANT_CREDENTIALS_KEY"),
        });
      }
    }),
  );
});

describe("sha256Hex", () => {
  it("computes the hex sha-256 digest", () => {
    expect(sha256Hex("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });
});
