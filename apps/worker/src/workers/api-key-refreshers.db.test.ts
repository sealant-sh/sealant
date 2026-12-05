import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  parseClaudeCredentialPayload,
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
import {
  persistClaudeCredentialsIfNewer,
  persistCodexAuthJsonIfNewer,
  SealantRuntime,
} from "@sealant/workspaces";
import { Effect, Layer } from "effect";

import { refreshClaudeSessionAccount } from "./refresh-claude-sessions.js";
import { refreshCodexSessionAccount } from "./refresh-codex-sessions.js";

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const fakeCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

const HOUR = 3_600_000;
const codexKey = "sk-proj-FAKEcodexkeyforthetests0000wxyz";
const claudeKey = "sk-ant-api03-FAKEclaudekeyforthetests000000wxyz";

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

    const account = (provider: "claude" | "codex", kind: string, payload: unknown) =>
      Effect.gen(function* () {
        const owner = `user_key_${randomUUID()}`;
        yield* db.insert(user).values({ id: owner, name: "key", email: `${owner}@example.test` });
        const plaintext = JSON.stringify(payload);
        return yield* run(
          Effect.flatMap(ConnectedAccountRepo, (accounts) =>
            accounts.createConnectedAccount({
              id: `cacc_${randomUUID()}`,
              ownerUserId: owner,
              provider,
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
    const listed = (provider: "claude" | "codex", kind: string) =>
      run(
        Effect.flatMap(ConnectedAccountRepo, (accounts) =>
          accounts.listActiveByProviderKind({ provider, kind }),
        ),
      ).pipe(Effect.map((rows) => rows.map((row) => row.id)));
    const untouched = (before: { readonly id: string; readonly provider: string }) =>
      Effect.gen(function* () {
        const after = yield* stored(before.id);
        expect(after).toMatchObject({ refreshClaimedUntil: null, lastSyncedAt: null });
        expect(after?.metadata).not.toHaveProperty("lastRefreshOutcome");
        const plaintext = JSON.parse((after?.encryptedPayload ?? "").slice("sealed:".length));
        expect(
          before.provider === "codex"
            ? parseCodexCredentialPayload(plaintext)
            : parseClaudeCredentialPayload(plaintext),
        ).toEqual({ apiKey: before.provider === "codex" ? codexKey : claudeKey });
      });

    it.live("the Codex sweeper never lists a key, and skips a key stored as an auth.json", () =>
      Effect.gen(function* () {
        const key = yield* account("codex", "api-key", { apiKey: codexKey });
        const legacy = yield* account("codex", "auth-json", {
          authJson: JSON.stringify({ OPENAI_API_KEY: codexKey, tokens: null }),
        });
        const candidates = yield* listed("codex", "auth-json");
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

    it.live("the Claude sweeper never lists a key, and skips one handed to it", () =>
      Effect.gen(function* () {
        const key = yield* account("claude", "api-key", { apiKey: claudeKey });
        expect(yield* listed("claude", "credentials-json")).not.toContain(key.id);
        expect(
          yield* run(
            refreshClaudeSessionAccount({
              account: key,
              credentialCipher: fakeCipher,
              targetOptions: {},
              now: Date.now(),
            }),
          ),
        ).toBe("skipped");
        yield* untouched(key);
      }),
    );

    it.live("a login read back from a workspace never replaces a key", () =>
      Effect.gen(function* () {
        const codex = yield* account("codex", "api-key", { apiKey: codexKey });
        const legacy = yield* account("codex", "auth-json", {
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
                sourceRevision: "unknown",
              }),
            ),
          ).toBe("skipped-api-key");
          yield* untouched(row);
        }

        const claude = yield* account("claude", "api-key", { apiKey: claudeKey });
        const session = JSON.stringify({
          claudeAiOauth: {
            accessToken: "sk-ant-oat01-fake",
            refreshToken: "sk-ant-ort01-fake",
            expiresAt: Date.now() + 8 * HOUR,
          },
        });
        expect(
          yield* run(
            persistClaudeCredentialsIfNewer({
              connectedAccountId: claude.id,
              observedCredentialsJson: session,
              credentialCipher: fakeCipher,
              source: "test",
              sourceRevision: "unknown",
            }),
          ),
        ).toBe("skipped-api-key");
        yield* untouched(claude);
      }),
    );

    it.live("a read-back login that spends a key never replaces a subscription", () =>
      Effect.gen(function* () {
        const authJson = JSON.stringify({
          tokens: { access_token: "at-fake", refresh_token: "rt-fake", account_id: "acct" },
          last_refresh: "2026-10-01T00:00:00.000Z",
        });
        const subscription = yield* account("codex", "auth-json", { authJson });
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
              sourceRevision: "unknown",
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
