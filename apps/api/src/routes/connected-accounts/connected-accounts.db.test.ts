import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import { CredentialCipher, type CredentialCipherService } from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  schema,
  SealantDB,
  user,
  ConnectedAccountRepoLayer,
  ConnectedAccountSyncRepoLayer,
  ConnectedAccountBindingRepoLayer,
  DatabaseTransactionLayer,
  ProfileRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";

import { TEST_CREDENTIALS_KEY, testApiEnv } from "../../config/api-env.fixture.js";
import { resolveSelectedConnectedAccount } from "../workspaces/connected-account-selection.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

let accounts: typeof import("./connected-accounts.module.js");
let profileModule: typeof import("../profiles/profiles.module.js");

const fakeCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

const resolveDefault = (ownerUserId: string) =>
  resolveSelectedConnectedAccount({ ownerUserId, provider: "claude", selection: "default" });

const token = (label: string) => `sk-ant-oat01-fake-${label}`;
const person = () =>
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const id = `user_default_${randomUUID()}`;
    yield* db.insert(user).values({ id, name: "person", email: `${id}@example.test` });
    return id;
  });

describe.skipIf(DATABASE_URL === undefined)("a person's default login (Postgres)", () => {
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      accounts = yield* Effect.promise(() => import("./connected-accounts.module.js"));
      profileModule = yield* Effect.promise(() => import("../profiles/profiles.module.js"));
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    const serviceLayer = () =>
      Layer.mergeAll(
        ConnectedAccountRepoLayer.layer,
        ConnectedAccountSyncRepoLayer.layer,
        ConnectedAccountBindingRepoLayer.layer,
        ProfileRepoLayer.layer,
        DatabaseTransactionLayer.layer,
      ).pipe(
        Layer.provideMerge(Layer.succeed(CredentialCipher, fakeCipher)),
        Layer.provideMerge(testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY })),
      );

    const run = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof serviceLayer>>>,
    ) => effect.pipe(Effect.provide(serviceLayer()));
    const refusal = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof serviceLayer>>>,
    ) => run(Effect.flip(effect));

    const connect = (
      ownerUserId: string,
      secret: string,
      target: {
        readonly name?: string;
        readonly accountId?: string;
        readonly makeDefault?: boolean;
      } = {},
    ) =>
      accounts.createConnectedAccount({
        payload: { ownerUserId, provider: "claude", secret, ...target },
      });
    const defaults = (ownerUserId: string) =>
      Effect.gen(function* () {
        return (yield* run(accounts.listConnectedAccounts({ ownerUserId }))).items
          .filter((account) => account.isDefault === true)
          .map((account) => account.connectedAccountId);
      });

    it.effect("names a person's first account default and chooses it", () =>
      Effect.gen(function* () {
        const owner = yield* person();
        const first = yield* run(connect(owner, token("one")));
        expect(first).toMatchObject({ name: "default", isDefault: true, credentialRevision: 1 });
        expect((yield* run(resolveDefault(owner))).id).toBe(first.connectedAccountId);
      }),
    );

    it.effect("names a first account default even when the connect named it", () =>
      Effect.gen(function* () {
        const owner = yield* person();
        const first = yield* run(connect(owner, token("one"), { name: "work" }));
        expect(first).toMatchObject({ name: "default", isDefault: true });
        expect((yield* run(resolveDefault(owner))).id).toBe(first.connectedAccountId);
      }),
    );

    it.effect("means the chosen default by `default`, not the account named default", () =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const owner = yield* person();
        const named = yield* run(connect(owner, token("one")));
        const chosen = yield* run(
          connect(owner, token("work"), { name: "work", makeDefault: true }),
        );

        const replaced = yield* run(connect(owner, token("work-2"), { name: "default" }));
        expect(replaced).toMatchObject({
          connectedAccountId: chosen.connectedAccountId,
          name: "work",
          credentialRevision: 2,
        });
        const untouched = (yield* run(
          accounts.listConnectedAccounts({ ownerUserId: owner }),
        )).items.find((account) => account.connectedAccountId === named.connectedAccountId);
        expect(untouched).toMatchObject({
          name: "default",
          isDefault: false,
          credentialRevision: 1,
        });

        const profileId = `prof_${randomUUID()}`;
        yield* db
          .insert(schema.profiles)
          .values({ id: profileId, ownerUserId: owner, slug: profileId, name: "p" });
        const bindings = yield* run(
          profileModule.setProfileCredentialBinding({
            profileId,
            payload: { ownerUserId: owner, provider: "claude", connectedAccountId: "default" },
          }),
        );
        expect(bindings.items).toEqual([
          expect.objectContaining({
            connectedAccountId: chosen.connectedAccountId,
            account: expect.objectContaining({ isDefault: true }),
          }),
        ]);
      }),
    );

    it.effect("with no default chosen, `default` names no account", () =>
      Effect.gen(function* () {
        const owner = yield* person();
        yield* run(connect(owner, token("one")));
        const work = yield* run(connect(owner, token("work"), { name: "work", makeDefault: true }));
        yield* run(
          accounts.archiveConnectedAccount({
            connectedAccountId: work.connectedAccountId,
            ownerUserId: owner,
          }),
        );
        yield* run(connect(owner, token("other"), { name: "other" }));

        expect(yield* refusal(connect(owner, token("two"), { name: "default" }))).toMatchObject({
          code: "connected-account-ambiguous",
        });
        expect(yield* defaults(owner)).toEqual([]);
      }),
    );

    it.effect(
      "replaces the only account on a connect without a target, and counts new bytes only",
      () =>
        Effect.gen(function* () {
          const owner = yield* person();
          const first = yield* run(connect(owner, token("one")));
          const again = yield* run(connect(owner, token("two")));
          expect(again).toMatchObject({
            connectedAccountId: first.connectedAccountId,
            isDefault: true,
            credentialRevision: 2,
          });
          const same = yield* run(connect(owner, token("two")));
          expect(same.credentialRevision).toBe(2);
        }),
    );

    it.effect(
      "with two accounts: refuses a connect without a target, replaces the one named, follows setDefault",
      () =>
        Effect.gen(function* () {
          const owner = yield* person();
          const first = yield* run(connect(owner, token("one")));
          const work = yield* run(connect(owner, token("work"), { name: "work" }));
          expect(work.isDefault).toBe(false);

          const ambiguous = yield* refusal(connect(owner, token("three")));
          expect(ambiguous).toMatchObject({ code: "connected-account-ambiguous" });
          expect(
            "candidateAccountIds" in ambiguous
              ? [...(ambiguous.candidateAccountIds ?? [])].toSorted()
              : [],
          ).toEqual([first.connectedAccountId, work.connectedAccountId].toSorted());

          const replaced = yield* run(
            connect(owner, token("work-2"), { accountId: work.connectedAccountId }),
          );
          expect(replaced).toMatchObject({
            connectedAccountId: work.connectedAccountId,
            isDefault: false,
            credentialRevision: 2,
          });
          expect((yield* run(resolveDefault(owner))).id).toBe(first.connectedAccountId);

          const chosen = {
            ownerUserId: owner,
            provider: "claude" as const,
            connectedAccountId: work.connectedAccountId,
          };
          expect(yield* run(accounts.chooseDefaultConnectedAccount(chosen))).toMatchObject({
            isDefault: true,
          });
          yield* run(accounts.chooseDefaultConnectedAccount(chosen));
          expect((yield* run(resolveDefault(owner))).id).toBe(work.connectedAccountId);
          expect(yield* defaults(owner)).toEqual([work.connectedAccountId]);
        }),
    );

    it.effect(
      "leaves no default when the default is disconnected, and never picks the other account",
      () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const owner = yield* person();
          const first = yield* run(connect(owner, token("one")));
          yield* run(connect(owner, token("work"), { name: "work" }));

          yield* run(
            accounts.archiveConnectedAccount({
              connectedAccountId: first.connectedAccountId,
              ownerUserId: owner,
            }),
          );
          expect(yield* defaults(owner)).toEqual([]);
          const pointers = yield* db.execute<{ readonly connected_account_id: string | null }>(
            `select connected_account_id from connected_account_defaults where owner_user_id = '${owner}'`,
            "objects",
          );
          expect(pointers, "the default row names no account").toEqual([
            { connected_account_id: null },
          ]);
          expect(yield* refusal(resolveDefault(owner))).toMatchObject({
            code: "connected-account-missing",
            provider: "claude",
          });
        }),
    );

    it.effect("makes a new account the default when asked to", () =>
      Effect.gen(function* () {
        const owner = yield* person();
        yield* run(connect(owner, token("one")));
        const work = yield* run(connect(owner, token("work"), { name: "work", makeDefault: true }));
        expect(work.isDefault).toBe(true);
        expect((yield* run(resolveDefault(owner))).id).toBe(work.connectedAccountId);
      }),
    );

    it.effect("refuses a default that is invalid or someone else's", () =>
      Effect.gen(function* () {
        const owner = yield* person();
        const stranger = yield* person();
        const first = yield* run(connect(owner, token("one")));
        const theirs = yield* run(connect(stranger, token("theirs")));

        expect(
          yield* refusal(
            accounts.chooseDefaultConnectedAccount({
              ownerUserId: owner,
              provider: "claude",
              connectedAccountId: theirs.connectedAccountId,
            }),
          ),
        ).toMatchObject({ _tag: "ConnectedAccountNotFoundError" });

        yield* run(
          accounts.markConnectedAccountInvalid({
            connectedAccountId: first.connectedAccountId,
            ownerUserId: owner,
          }),
        );
        expect(
          yield* refusal(
            accounts.chooseDefaultConnectedAccount({
              ownerUserId: owner,
              provider: "claude",
              connectedAccountId: first.connectedAccountId,
            }),
          ),
        ).toMatchObject({ code: "connected-account-invalid" });
      }),
    );

    it.effect("marks nothing invalid for a refusal of a credential that was since replaced", () =>
      Effect.gen(function* () {
        const owner = yield* person();
        const first = yield* run(connect(owner, token("one")));
        yield* run(connect(owner, token("two")));

        const stale = yield* run(
          accounts.markConnectedAccountInvalid({
            connectedAccountId: first.connectedAccountId,
            ownerUserId: owner,
            revision: 1,
          }),
        );
        expect(stale).toMatchObject({
          outcome: "superseded",
          status: "active",
          credentialRevision: 2,
        });

        const current = yield* run(
          accounts.markConnectedAccountInvalid({
            connectedAccountId: first.connectedAccountId,
            ownerUserId: owner,
            revision: 2,
          }),
        );
        expect(current).toMatchObject({ outcome: "marked", status: "invalid", isDefault: true });
      }),
    );
  });
});

const claudeKey = (label: string) => `sk-ant-api03-FAKE${label.padEnd(40, "0")}`;
const claudeUserKey = (label: string) => `sk-ant-usr-FAKE${label.padEnd(40, "0")}`;
const codexKey = (label: string) => `sk-proj-FAKE${label.padEnd(30, "0")}`;
const chatgptLogin = (label: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    tokens: { access_token: `at-fake-${label}`, refresh_token: `rt-fake-${label}` },
    last_refresh: "2026-10-01T00:00:00.000Z",
    ...extra,
  });
const keyPerson = () =>
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const id = `user_key_${randomUUID()}`;
    yield* db.insert(user).values({ id, name: "person", email: `${id}@example.test` });
    return id;
  });

const sealed = (connectedAccountId: string) =>
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const [row] = yield* db.execute<{ readonly encrypted_payload: string }>(
      `select encrypted_payload from connected_accounts where id = '${connectedAccountId}'`,
      "objects",
    );
    return JSON.parse((row?.encrypted_payload ?? "").slice("sealed:".length));
  });

describe.skipIf(DATABASE_URL === undefined)("API-key logins (Postgres)", () => {
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      accounts = yield* Effect.promise(() => import("./connected-accounts.module.js"));
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    const serviceLayer = () =>
      Layer.mergeAll(
        ConnectedAccountRepoLayer.layer,
        ConnectedAccountSyncRepoLayer.layer,
        ConnectedAccountBindingRepoLayer.layer,
        ProfileRepoLayer.layer,
        DatabaseTransactionLayer.layer,
      ).pipe(
        Layer.provideMerge(Layer.succeed(CredentialCipher, fakeCipher)),
        Layer.provideMerge(testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY })),
      );
    const run = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof serviceLayer>>>,
    ) => effect.pipe(Effect.provide(serviceLayer()));
    const refusal = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof serviceLayer>>>,
    ) => run(Effect.flip(effect));

    const connect = (
      ownerUserId: string,
      provider: "claude" | "codex" | "github" | "pi" | "opencode",
      secret: string,
      target: {
        readonly name?: string;
        readonly accountId?: string;
        readonly makeDefault?: boolean;
        readonly login?: "subscription" | "api-key";
      } = {},
    ) => accounts.createConnectedAccount({ payload: { ownerUserId, provider, secret, ...target } });
    const list = (ownerUserId: string) => run(accounts.listConnectedAccounts({ ownerUserId }));

    it.effect("seals only the named tool's ChatGPT login and refuses a workspace copy", () =>
      Effect.gen(function* () {
        const owner = yield* keyPerson();
        for (const [provider, key] of [
          ["pi", "openai-codex"],
          ["opencode", "openai"],
        ] as const) {
          const entry = {
            type: "oauth",
            access: "fake-access-1234",
            refresh: "fake-refresh",
            expires: 1_900_000_000_000,
            accountId: "acct",
          };
          const raw = JSON.stringify({
            [key]: { ...entry, extra: "discard" },
            other: { key: "unrelated" },
          });
          const account = yield* run(connect(owner, provider, raw));
          expect(account).toMatchObject({
            kind: `${provider}-auth-json`,
            login: { kind: "subscription" },
            metadata: { accountId: "acct", expiresAt: entry.expires, tokenSuffix: "1234" },
          });
          expect(yield* sealed(account.connectedAccountId)).toEqual({
            authJson: JSON.stringify({ [key]: entry }),
          });
          expect(JSON.stringify(account)).not.toContain("fake-");
          for (const refresh of ["", "sealant-copy-cannot-refresh"]) {
            const error = yield* refusal(
              connect(owner, provider, JSON.stringify({ [key]: { ...entry, refresh } })),
            );
            expect(error).toMatchObject({ _tag: "ConnectedAccountBadRequestError" });
          }
        }
      }),
    );

    it.effect("connects each key shape as an api-key account holding the key alone", () =>
      Effect.gen(function* () {
        const shapes = [
          { provider: "claude", secret: `  ${claudeKey("claude")}\n`, key: claudeKey("claude") },
          { provider: "claude", secret: claudeUserKey("user"), key: claudeUserKey("user") },
          { provider: "codex", secret: codexKey("bare"), key: codexKey("bare") },
          {
            provider: "codex",
            secret: JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: codexKey("file") }),
            key: codexKey("file"),
          },
          {
            provider: "codex",
            secret: JSON.stringify({ OPENAI_API_KEY: codexKey("old"), tokens: null }),
            key: codexKey("old"),
          },
          {
            provider: "codex",
            secret: chatgptLogin("both", { auth_mode: "apikey", OPENAI_API_KEY: codexKey("both") }),
            key: codexKey("both"),
          },
        ] as const;
        for (const shape of shapes) {
          const owner = yield* keyPerson();
          const account = yield* run(connect(owner, shape.provider, shape.secret));
          expect(account).toMatchObject({
            provider: shape.provider,
            name: "default",
            kind: "api-key",
            isDefault: true,
            login: { kind: "api-key", suffix: shape.key.slice(-4) },
            metadata: { tokenSuffix: shape.key.slice(-4) },
          });
          expect(yield* sealed(account.connectedAccountId)).toEqual({ apiKey: shape.key });
        }
      }),
    );

    it.effect("keeps a ChatGPT login a subscription, and refuses what it cannot tell or run", () =>
      Effect.gen(function* () {
        const owner = yield* keyPerson();
        const chatgpt = yield* run(
          connect(
            owner,
            "codex",
            chatgptLogin("sub", { auth_mode: "chatgpt", OPENAI_API_KEY: codexKey("x") }),
          ),
        );
        expect(chatgpt).toMatchObject({ kind: "auth-json", login: { kind: "subscription" } });

        const refusals: ReadonlyArray<{
          readonly provider: "claude" | "codex";
          readonly secret: string;
          readonly says: string;
        }> = [
          {
            provider: "codex",
            secret: chatgptLogin("both", { OPENAI_API_KEY: codexKey("y") }),
            says: "auth_mode",
          },
          {
            provider: "claude",
            secret: "sk-ant-admin01-FAKE0000000000000000000000000000",
            says: "An Admin API key cannot run a model.",
          },
          { provider: "codex", secret: claudeKey("wrong"), says: "Anthropic key" },
          { provider: "codex", secret: claudeUserKey("wrong"), says: "Anthropic key" },
          { provider: "codex", secret: "not a key", says: "OpenAI API key" },
          ...(
            [
              ["sk-admin-FAKEadminkeyforthetests00000", "An Admin API key cannot run a model."],
              [claudeKey("wrapped"), "Anthropic key"],
              ["   ", 'starts with "sk-"'],
              ["abc", 'starts with "sk-"'],
              ["sk-short", "not a whole Codex API key"],
            ] as const
          ).map(([key, says]) => ({
            provider: "codex" as const,
            secret: JSON.stringify({ OPENAI_API_KEY: key }),
            says,
          })),
        ];
        for (const { provider, secret, says } of refusals) {
          const fresh = yield* keyPerson();
          expect(yield* refusal(connect(fresh, provider, secret))).toMatchObject({
            _tag: "ConnectedAccountBadRequestError",
            message: expect.stringContaining(says),
          });
          expect((yield* list(fresh)).items).toEqual([]);
        }
      }),
    );

    it.effect(
      "adds a key beside a subscription, leaves the default, and replaces only the key after",
      () =>
        Effect.gen(function* () {
          const owner = yield* keyPerson();
          const subscription = yield* run(connect(owner, "claude", token("sub")));
          const key = yield* run(connect(owner, "claude", claudeKey("one")));
          expect(key).toMatchObject({ name: "api-key", isDefault: false, kind: "api-key" });
          expect(key.connectedAccountId).not.toBe(subscription.connectedAccountId);

          const again = yield* run(connect(owner, "claude", claudeKey("two")));
          expect(again).toMatchObject({
            connectedAccountId: key.connectedAccountId,
            credentialRevision: 2,
            login: { kind: "api-key", suffix: claudeKey("two").slice(-4) },
          });
          const reconnected = yield* run(connect(owner, "claude", token("sub-2")));
          expect(reconnected).toMatchObject({
            connectedAccountId: subscription.connectedAccountId,
            isDefault: true,
            credentialRevision: 2,
          });
          expect((yield* list(owner)).items).toHaveLength(2);
        }),
    );

    it.effect("names a new account by class, with a number when the name is taken", () =>
      Effect.gen(function* () {
        const owner = yield* keyPerson();
        yield* run(connect(owner, "codex", chatgptLogin("first")));
        yield* run(connect(owner, "codex", chatgptLogin("named"), { name: "api-key" }));
        expect(yield* run(connect(owner, "codex", codexKey("key")))).toMatchObject({
          name: "api-key-2",
          kind: "api-key",
          isDefault: false,
        });

        const keyFirst = yield* keyPerson();
        yield* run(connect(keyFirst, "codex", codexKey("first")));
        expect(yield* run(connect(keyFirst, "codex", chatgptLogin("sub")))).toMatchObject({
          name: "subscription",
          kind: "auth-json",
          isDefault: false,
        });
      }),
    );

    it.effect("refuses a connect without a target among two subscriptions, naming only those", () =>
      Effect.gen(function* () {
        const owner = yield* keyPerson();
        const first = yield* run(connect(owner, "claude", token("one")));
        const second = yield* run(connect(owner, "claude", token("two"), { name: "work" }));
        yield* run(connect(owner, "claude", claudeKey("key")));

        const ambiguous = yield* refusal(connect(owner, "claude", token("three")));
        expect(ambiguous).toMatchObject({ code: "connected-account-ambiguous" });
        expect(
          "candidateAccountIds" in ambiguous
            ? [...(ambiguous.candidateAccountIds ?? [])].toSorted()
            : [],
        ).toEqual([first.connectedAccountId, second.connectedAccountId].toSorted());
      }),
    );

    it.effect("refuses a secret of the other login class than expected, storing nothing", () =>
      Effect.gen(function* () {
        const owner = yield* keyPerson();
        expect(
          yield* refusal(connect(owner, "claude", token("sub"), { login: "api-key" })),
        ).toMatchObject({ message: "That is a Claude subscription login, not an API key." });
        expect(
          yield* refusal(connect(owner, "claude", claudeUserKey("sub"), { login: "subscription" })),
        ).toMatchObject({ message: "That is a Claude API key, not a subscription login." });
        expect(
          yield* refusal(connect(owner, "codex", codexKey("key"), { login: "subscription" })),
        ).toMatchObject({ message: "That is a Codex API key, not a subscription login." });
        expect(
          yield* refusal(connect(owner, "github", "gho_fake", { login: "subscription" })),
        ).toMatchObject({ _tag: "ConnectedAccountBadRequestError" });
        expect((yield* list(owner)).items).toEqual([]);

        expect(
          yield* run(connect(owner, "claude", claudeKey("key"), { login: "api-key" })),
        ).toMatchObject({ kind: "api-key" });
        expect(
          yield* run(
            connect(owner, "claude", claudeUserKey("key"), { name: "linked", login: "api-key" }),
          ),
        ).toMatchObject({ kind: "api-key", login: { kind: "api-key" } });
      }),
    );

    it.effect("never lets a subscription replace a key stored before keys had a kind", () =>
      Effect.gen(function* () {
        const owner = yield* keyPerson();
        const legacy = yield* run(
          Effect.flatMap(ConnectedAccountRepo, (repo) =>
            Effect.gen(function* () {
              const plaintext = JSON.stringify({
                authJson: JSON.stringify({ OPENAI_API_KEY: codexKey("legacy"), tokens: null }),
              });
              const created = yield* repo.createConnectedAccount({
                id: `cacc_${randomUUID()}`,
                ownerUserId: owner,
                provider: "codex",
                name: "default",
                kind: "auth-json",
                encryptedPayload: `sealed:${plaintext}`,
                encryptionKeyId: "k-test",
                payloadSha256: randomUUID(),
                metadata: {},
              });
              yield* repo.setDefault({
                ownerUserId: owner,
                provider: "codex",
                connectedAccountId: created.id,
              });
              return created;
            }),
          ),
        );
        const before = yield* sealed(legacy.id);

        const subscription = yield* run(connect(owner, "codex", chatgptLogin("sub")));
        expect(subscription).toMatchObject({ name: "subscription", kind: "auth-json" });
        expect(subscription.connectedAccountId).not.toBe(legacy.id);
        expect(yield* sealed(legacy.id)).toEqual(before);

        const key = yield* run(connect(owner, "codex", codexKey("new")));
        expect(key).toMatchObject({ connectedAccountId: legacy.id, kind: "api-key" });
      }),
    );

    it.effect("keeps a person's key history after their key is replaced with a subscription", () =>
      Effect.gen(function* () {
        const owner = yield* keyPerson();
        const key = yield* run(connect(owner, "codex", codexKey("key")));
        const replaced = yield* run(
          connect(owner, "codex", chatgptLogin("sub"), { accountId: key.connectedAccountId }),
        );
        expect(replaced).toMatchObject({
          connectedAccountId: key.connectedAccountId,
          kind: "auth-json",
        });
        expect(yield* list(owner)).toMatchObject({
          items: [expect.objectContaining({ login: { kind: "subscription" } })],
          hasApiKeyHistory: true,
        });
      }),
    );

    it.effect("remembers that a person once connected a key, after it is gone", () =>
      Effect.gen(function* () {
        const owner = yield* keyPerson();
        yield* run(connect(owner, "codex", chatgptLogin("sub")));
        expect((yield* list(owner)).hasApiKeyHistory).toBe(false);
        const key = yield* run(connect(owner, "codex", codexKey("key")));
        expect((yield* list(owner)).hasApiKeyHistory).toBe(true);
        yield* run(
          accounts.archiveConnectedAccount({
            connectedAccountId: key.connectedAccountId,
            ownerUserId: owner,
          }),
        );
        const after = yield* list(owner);
        expect(after.items.map((account) => account.kind)).toEqual(["auth-json"]);
        expect(after.hasApiKeyHistory).toBe(true);
      }),
    );
  });
});
const endpointPerson = () =>
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const id = `user_endpoint_${randomUUID()}`;
    yield* db.insert(user).values({ id, name: "person", email: `${id}@example.test` });
    return id;
  });

describe.skipIf(DATABASE_URL === undefined)("API keys on an endpoint (Postgres)", () => {
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      accounts = yield* Effect.promise(() => import("./connected-accounts.module.js"));
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    const serviceLayer = () =>
      Layer.mergeAll(
        ConnectedAccountRepoLayer.layer,
        ConnectedAccountSyncRepoLayer.layer,
        ConnectedAccountBindingRepoLayer.layer,
        ProfileRepoLayer.layer,
        DatabaseTransactionLayer.layer,
      ).pipe(
        Layer.provideMerge(Layer.succeed(CredentialCipher, fakeCipher)),
        Layer.provideMerge(testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY })),
      );
    const run = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof serviceLayer>>>,
    ) => effect.pipe(Effect.provide(serviceLayer()));
    const refusal = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof serviceLayer>>>,
    ) => run(Effect.flip(effect));

    const connect = (
      ownerUserId: string,
      provider: "claude" | "codex" | "github" | "pi" | "opencode",
      secret: string,
      options: { readonly endpoint?: string; readonly login?: "subscription" | "api-key" } = {},
    ) =>
      accounts.createConnectedAccount({ payload: { ownerUserId, provider, secret, ...options } });
    const list = (ownerUserId: string) => run(accounts.listConnectedAccounts({ ownerUserId }));

    it.effect("seals the endpoint with the key, and the summary names only its host", () =>
      Effect.gen(function* () {
        const owner = yield* endpointPerson();
        const claude = yield* run(
          connect(owner, "claude", claudeKey("gw"), {
            endpoint: "https://gateway.example.test:8443/anthropic/",
          }),
        );
        expect(claude).toMatchObject({
          kind: "api-key",
          login: {
            kind: "api-key",
            suffix: claudeKey("gw").slice(-4),
            endpointHost: "gateway.example.test:8443",
          },
        });
        expect(yield* sealed(claude.connectedAccountId)).toEqual({
          apiKey: claudeKey("gw"),
          baseUrl: "https://gateway.example.test:8443/anthropic",
        });

        const codex = yield* run(
          connect(owner, "codex", codexKey("gw"), { endpoint: "http://10.0.0.9/v1" }),
        );
        expect(codex.login).toEqual({
          kind: "api-key",
          suffix: codexKey("gw").slice(-4),
          endpointHost: "10.0.0.9",
        });
        expect(yield* sealed(codex.connectedAccountId)).toEqual({
          apiKey: codexKey("gw"),
          baseUrl: "http://10.0.0.9/v1",
        });

        const listed = JSON.stringify(yield* list(owner));
        expect(listed).not.toContain("/anthropic");
        expect(listed).not.toContain("http://10.0.0.9");
      }),
    );

    it.effect("takes a placeholder key only with an endpoint, and never an Admin key", () =>
      Effect.gen(function* () {
        const owner = yield* endpointPerson();
        for (const provider of ["claude", "codex"] as const) {
          const account = yield* run(
            connect(owner, provider, " not-a-real-key\n", {
              endpoint: "https://gateway.example.test",
            }),
          );
          expect(account.login).toMatchObject({ kind: "api-key", suffix: "-key" });
          expect(yield* sealed(account.connectedAccountId)).toEqual({
            apiKey: "not-a-real-key",
            baseUrl: "https://gateway.example.test",
          });
        }

        const refused: ReadonlyArray<readonly ["claude" | "codex", string, string | undefined]> = [
          ["claude", "not-a-real-key", undefined],
          ["codex", "not-a-real-key", undefined],
          ["claude", "two words", "https://gateway.example.test"],
          [
            "claude",
            "sk-ant-admin01-FAKEadminkeyforthetests0000000",
            "https://gateway.example.test",
          ],
          ["codex", "sk-admin-FAKEadminkeyforthetests00000", "https://gateway.example.test"],
        ];
        for (const [provider, secret, endpoint] of refused) {
          const fresh = yield* endpointPerson();
          expect(
            yield* refusal(
              connect(fresh, provider, secret, endpoint === undefined ? {} : { endpoint }),
            ),
          ).toMatchObject({ _tag: "ConnectedAccountBadRequestError" });
          expect((yield* list(fresh)).items).toEqual([]);
        }
      }),
    );

    it.effect(
      "refuses an endpoint that is not an absolute http or https base URL, storing nothing",
      () =>
        Effect.gen(function* () {
          const endpoints = [
            ["ftp://gateway.example.test/v1", "absolute http: or https: URL"],
            ["https://user:secret@gateway.example.test/v1", "user name or password"],
            ["https://gateway.example.test/v1#top", "fragment"],
            ["https://gateway.example.test/v1?team=a", "query string"],
            ["/v1/messages", "absolute http: or https: URL"],
            ["http://", "absolute http: or https: URL"],
          ] as const;
          for (const [endpoint, says] of endpoints) {
            const owner = yield* endpointPerson();
            expect(
              yield* refusal(connect(owner, "claude", claudeKey("x"), { endpoint })),
            ).toMatchObject({
              _tag: "ConnectedAccountBadRequestError",
              message: expect.stringContaining(says),
            });
            expect((yield* list(owner)).items).toEqual([]);
          }
        }),
    );

    it.effect("refuses an endpoint with any login that is not an API key, storing nothing", () =>
      Effect.gen(function* () {
        const endpoint = "https://gateway.example.test";
        const owner = yield* endpointPerson();
        expect(yield* refusal(connect(owner, "claude", token("sub"), { endpoint }))).toMatchObject({
          _tag: "ConnectedAccountBadRequestError",
          message: expect.stringContaining("only for an API key login"),
        });
        expect(
          yield* refusal(connect(owner, "codex", chatgptLogin("sub"), { endpoint })),
        ).toMatchObject({ message: expect.stringContaining("only for an API key login") });
        expect(
          yield* refusal(
            connect(owner, "claude", claudeKey("x"), { endpoint, login: "subscription" }),
          ),
        ).toMatchObject({ message: expect.stringContaining("only for an API key login") });
        expect(yield* refusal(connect(owner, "github", "gho_fake", { endpoint }))).toMatchObject({
          _tag: "ConnectedAccountBadRequestError",
        });
        expect((yield* list(owner)).items).toEqual([]);
      }),
    );

    it.effect("clears the endpoint on a reconnect without one", () =>
      Effect.gen(function* () {
        const owner = yield* endpointPerson();
        const first = yield* run(
          connect(owner, "codex", codexKey("one"), { endpoint: "https://gateway.example.test/v1" }),
        );
        const again = yield* run(connect(owner, "codex", codexKey("two")));
        expect(again.connectedAccountId).toBe(first.connectedAccountId);
        expect(again.login).toEqual({ kind: "api-key", suffix: codexKey("two").slice(-4) });
        expect(again.metadata).not.toHaveProperty("endpointHost");
        expect(yield* sealed(again.connectedAccountId)).toEqual({ apiKey: codexKey("two") });
      }),
    );
  });
});
