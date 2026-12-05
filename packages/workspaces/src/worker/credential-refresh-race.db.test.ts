import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import { sha256Hex, type CredentialCipherService } from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  SealantDB,
  user,
  ConnectedAccountRepoLayer,
  ConnectedAccountSyncRepoLayer,
  ConnectedAccountSyncRepo,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";

import { persistClaudeCredentialsIfNewer } from "./claude-credentials-sync-back.js";
import { persistCodexAuthJsonIfNewer } from "./codex-auth-sync-back.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const fakeCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

const HOUR = 3_600_000;

const claudeFile = (label: string, expiresAt: number) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: `sk-ant-oat01-fake-${label}`,
      refreshToken: `sk-ant-ort01-fake-${label}`,
      expiresAt,
      scopes: ["user:inference"],
    },
  });

const codexFile = (label: string, lastRefresh: string) =>
  JSON.stringify({
    tokens: { refresh_token: `rt-fake-${label}`, account_id: `acct-${label}` },
    last_refresh: lastRefresh,
  });
const run = <A, E>(effect: Effect.Effect<A, E, ConnectedAccountRepo | ConnectedAccountSyncRepo>) =>
  effect.pipe(
    Effect.provide(
      Layer.mergeAll(ConnectedAccountRepoLayer.layer, ConnectedAccountSyncRepoLayer.layer),
    ),
  );

describe.skipIf(DATABASE_URL === undefined)("a refresh racing a reconnect (Postgres)", () => {
  const Fixture = SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""));

  layer(Fixture, { excludeTestServices: true })((it) => {
    const account = (input: {
      readonly provider: "claude" | "codex";
      readonly kind: string;
      readonly payload: string;
    }) =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const owner = `user_race_${randomUUID()}`;
        yield* db.insert(user).values({ id: owner, name: "race", email: `${owner}@example.test` });
        return yield* run(
          Effect.flatMap(ConnectedAccountRepo, (accounts) =>
            accounts.createConnectedAccount({
              id: `cacc_${randomUUID()}`,
              ownerUserId: owner,
              provider: input.provider,
              name: "default",
              kind: input.kind,
              encryptedPayload: `sealed:${input.payload}`,
              encryptionKeyId: "k-test",
              payloadSha256: sha256Hex(input.payload),
              metadata: {},
            }),
          ),
        );
      });

    const reconnect = (id: string, payload: string) =>
      run(
        Effect.flatMap(ConnectedAccountSyncRepo, (accounts) =>
          accounts.replacePayload({
            id,
            encryptedPayload: `sealed:${payload}`,
            encryptionKeyId: "k-test",
            payloadSha256: sha256Hex(payload),
            metadata: {},
          }),
        ),
      );

    const stored = (id: string) =>
      run(Effect.flatMap(ConnectedAccountRepo, (accounts) => accounts.getById(id)));

    it.effect("keeps the reconnected Claude login when the old one's refresh comes back", () =>
      Effect.gen(function* () {
        const now = Date.now();
        const first = yield* account({
          provider: "claude",
          kind: "credentials-json",
          payload: JSON.stringify({ credentialsJson: claudeFile("a", now - HOUR) }),
        });
        expect(first.credentialRevision).toBe(1);
        const reconnected = JSON.stringify({ credentialsJson: claudeFile("b", now + HOUR) });
        expect((yield* reconnect(first.id, reconnected))?.credentialRevision).toBe(2);

        const outcome = yield* run(
          persistClaudeCredentialsIfNewer({
            connectedAccountId: first.id,
            observedCredentialsJson: claudeFile("a-refreshed", now + 8 * HOUR),
            credentialCipher: fakeCipher,
            source: "test",
            sourceRevision: first.credentialRevision,
          }),
        );

        expect(outcome).toBe("skipped-superseded");
        expect(yield* stored(first.id)).toMatchObject({
          encryptedPayload: `sealed:${reconnected}`,
          credentialRevision: 2,
        });
      }),
    );

    it.effect("keeps the reconnected Codex login when the old one's refresh comes back", () =>
      Effect.gen(function* () {
        const first = yield* account({
          provider: "codex",
          kind: "auth-json",
          payload: JSON.stringify({ authJson: codexFile("a", "2026-10-01T00:00:00.000Z") }),
        });
        const reconnected = JSON.stringify({
          authJson: codexFile("b", "2026-10-02T00:00:00.000Z"),
        });
        yield* reconnect(first.id, reconnected);

        const outcome = yield* run(
          persistCodexAuthJsonIfNewer({
            connectedAccountId: first.id,
            observedAuthJson: codexFile("a-refreshed", "2026-10-03T00:00:00.000Z"),
            credentialCipher: fakeCipher,
            source: "test",
            sourceRevision: first.credentialRevision,
          }),
        );

        expect(outcome).toBe("skipped-superseded");
        expect(yield* stored(first.id)).toMatchObject({
          encryptedPayload: `sealed:${reconnected}`,
          credentialRevision: 2,
        });
      }),
    );

    it.effect("stores a refresh of the credential that is still there", () =>
      Effect.gen(function* () {
        const now = Date.now();
        const first = yield* account({
          provider: "claude",
          kind: "credentials-json",
          payload: JSON.stringify({ credentialsJson: claudeFile("a", now - HOUR) }),
        });

        const outcome = yield* run(
          persistClaudeCredentialsIfNewer({
            connectedAccountId: first.id,
            observedCredentialsJson: claudeFile("a-refreshed", now + 8 * HOUR),
            credentialCipher: fakeCipher,
            source: "test",
            sourceRevision: first.credentialRevision,
          }),
        );

        expect(outcome).toBe("synced");
        expect((yield* stored(first.id))?.credentialRevision).toBe(2);
      }),
    );

    it.effect("writes no payload over a revision it no longer holds", () =>
      Effect.gen(function* () {
        const first = yield* account({ provider: "claude", kind: "oauth-token", payload: "one" });
        yield* reconnect(first.id, "two");

        const stale = yield* run(
          Effect.flatMap(ConnectedAccountSyncRepo, (accounts) =>
            accounts.replacePayload({
              id: first.id,
              encryptedPayload: "sealed:three",
              encryptionKeyId: "k-test",
              payloadSha256: sha256Hex("three"),
              metadata: {},
              expectedRevision: 1,
            }),
          ),
        );

        expect(stale).toBeUndefined();
        expect(yield* stored(first.id)).toMatchObject({
          encryptedPayload: "sealed:two",
          credentialRevision: 2,
        });
      }),
    );
  });
});
