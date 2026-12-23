import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  parseCodexCredentialPayload,
  sha256Hex,
  type CredentialCipherService,
} from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  type DB,
  SealantDB,
  user,
  ConnectedAccountRepoLayer,
  ConnectedAccountSyncRepoLayer,
  ConnectedAccountBindingRepoLayer,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  CredentialPlacementRepoLayer,
  WorkspaceCredentialHomeRepoLayer,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { makeSealantDBs } from "@sealant/db/testing/handles";
import { persistCodexAuthJsonIfNewer, SealantRuntime } from "@sealant/workspaces";
import { Effect, Layer } from "effect";

import { refreshCodexSessionAccount } from "./refresh-codex-sessions.js";

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const fakeCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

const codexKey = "sk-proj-FAKEcodexkeyforthetests0000wxyz";

describe.skipIf(DATABASE_URL === undefined)(
  "an API key is never refreshed or written back (Postgres)",
  () => {
    let db: DB;

    beforeAll(async () => {
      db = await databases.open(DATABASE_URL ?? "");
    });

    const layer = () =>
      Layer.mergeAll(
        ConnectedAccountRepoLayer.layer,
        ConnectedAccountSyncRepoLayer.layer,
        ConnectedAccountBindingRepoLayer.layer,
        WorkspaceRuntimeInstanceRepoLayer.layer,
        WorkspaceRuntimeLaunchRepoLayer.layer,
        WorkspaceRuntimeRemainsRepoLayer.layer,
        WorkspaceCredentialHomeRepoLayer.layer,
        CredentialPlacementRepoLayer.layer,
        // Nothing here reaches a workspace's daemon: a call to it fails the test by name.
        Layer.succeed(SealantRuntime, fakeService<SealantRuntime["Service"]>({})),
      ).pipe(Layer.provide(Layer.succeed(SealantDB, db)));
    const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof layer>>>) =>
      effect.pipe(Effect.provide(layer()));

    const account = (kind: string, payload: unknown) =>
      Effect.gen(function* () {
        const owner = `user_key_${randomUUID()}`;
        yield* db.insert(user).values({ id: owner, name: "key", email: `${owner}@example.test` });
        const plaintext = JSON.stringify(payload);
        return yield* run(
          Effect.flatMap(ConnectedAccountRepo, (accounts) =>
            accounts.createConnectedAccount({
              id: `cacc_${randomUUID()}`,
              ownerUserId: owner,
              provider: "codex",
              name: "default",
              kind,
              encryptedPayload: `sealed:${plaintext}`,
              encryptionKeyId: "k-test",
              payloadSha256: sha256Hex(plaintext),
              metadata: { tokenSuffix: "wxyz" },
            }),
          ),
        );
      });
    const stored = (id: string) =>
      run(Effect.flatMap(ConnectedAccountRepo, (accounts) => accounts.getById(id)));
    const listed = (kind: string) =>
      run(
        Effect.flatMap(ConnectedAccountRepo, (accounts) =>
          accounts.listActiveByProviderKind({ provider: "codex", kind }),
        ),
      ).pipe(Effect.map((rows) => rows.map((row) => row.id)));
    const untouched = (before: { readonly id: string }) =>
      Effect.gen(function* () {
        const after = yield* stored(before.id);
        expect(after).toMatchObject({ refreshClaimedUntil: null, lastSyncedAt: null });
        expect(after?.metadata).not.toHaveProperty("lastRefreshOutcome");
        const plaintext = JSON.parse((after?.encryptedPayload ?? "").slice("sealed:".length));
        expect(parseCodexCredentialPayload(plaintext)).toEqual({ apiKey: codexKey });
      });

    it.live("the Codex sweeper never lists a key, and skips a key stored as an auth.json", () =>
      Effect.gen(function* () {
        const key = yield* account("api-key", { apiKey: codexKey });
        const legacy = yield* account("auth-json", {
          authJson: JSON.stringify({ OPENAI_API_KEY: codexKey, tokens: null }),
        });
        const candidates = yield* listed("auth-json");
        expect(candidates).not.toContain(key.id);
        for (const row of [key, legacy]) {
          expect(
            yield* run(
              refreshCodexSessionAccount({
                account: row,
                credentialCipher: fakeCipher,
                targetOptions: {},
                now: Date.now(),
              }),
            ),
          ).toBe("skipped");
          yield* untouched(row);
        }
      }),
    );

    it.live("a refreshed login never replaces a key", () =>
      Effect.gen(function* () {
        const codex = yield* account("api-key", { apiKey: codexKey });
        const legacy = yield* account("auth-json", {
          authJson: JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: codexKey }),
        });
        const chatgpt = JSON.stringify({
          tokens: { access_token: "at-fake", refresh_token: "rt-fake", account_id: "acct" },
          last_refresh: new Date().toISOString(),
        });
        for (const row of [codex, legacy]) {
          expect(
            yield* run(
              persistCodexAuthJsonIfNewer({
                connectedAccountId: row.id,
                observedAuthJson: chatgpt,
                credentialCipher: fakeCipher,
                source: "test",
                sourceRevision: row.credentialRevision,
              }),
            ),
          ).toBe("skipped-api-key");
          yield* untouched(row);
        }
      }),
    );

    it.live("a refreshed login that spends a key never replaces a subscription", () =>
      Effect.gen(function* () {
        const authJson = JSON.stringify({
          tokens: { access_token: "at-fake", refresh_token: "rt-fake", account_id: "acct" },
          last_refresh: "2026-10-01T00:00:00.000Z",
        });
        const subscription = yield* account("auth-json", { authJson });
        const spendsKey = JSON.stringify({
          auth_mode: "apikey",
          OPENAI_API_KEY: codexKey,
          tokens: { access_token: "at-new", refresh_token: "rt-new", account_id: "acct" },
          last_refresh: new Date().toISOString(),
        });
        expect(
          yield* run(
            persistCodexAuthJsonIfNewer({
              connectedAccountId: subscription.id,
              observedAuthJson: spendsKey,
              credentialCipher: fakeCipher,
              source: "test",
              sourceRevision: subscription.credentialRevision,
            }),
          ),
        ).toBe("skipped-api-key");
        const after = yield* stored(subscription.id);
        expect(JSON.parse((after?.encryptedPayload ?? "").slice("sealed:".length))).toEqual({
          authJson,
        });
      }),
    );
  },
);
