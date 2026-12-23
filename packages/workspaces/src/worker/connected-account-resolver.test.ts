import { describe, expect, it } from "@effect/vitest";
import type { CredentialCipherService, CredentialInjection } from "@sealant/credentials";
import {
  antigravityTokenCopy,
  claudeCredentialsCopy,
  codexAuthJsonCopy,
  CredentialCipherError,
} from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  type ConnectedAccount,
  type ConnectedAccountRepoService,
  type UpdateConnectedAccountSyncStateInput,
  ConnectedAccountRepoUnexpectedError,
  ConnectedAccountSyncRepo,
  type ConnectedAccountSyncRepoService,
  ConnectedAccountBindingRepo,
  type ConnectedAccountBindingRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { connectedAccountRow } from "@sealant/db/testing/rows";
import { newWorkspaceSchema, type NewWorkspace } from "@sealant/validators";
import { Effect, Layer, Schema } from "effect";
import { vi } from "vitest";

import { resolveCredentialInjections } from "./connected-account-resolver.js";
import { WorkspaceBuildJobProcessingError } from "./errors.js";

/** Reversible fake cipher: "sealed:<plaintext>" — decrypt just strips the prefix. */
const fakeCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) =>
    sealed.startsWith("sealed:")
      ? Effect.succeed(sealed.slice("sealed:".length))
      : Effect.fail(new CredentialCipherError({ operation: "decrypt", message: "bad seal" })),
};

const createAccount = (overrides: Partial<ConnectedAccount> = {}): ConnectedAccount =>
  connectedAccountRow({
    id: "cacc_1",
    ownerUserId: "usr_1",
    provider: "claude",
    name: "default",
    kind: "oauth-token",
    status: "active",
    encryptedPayload: `sealed:${JSON.stringify({ token: "sk-ant-oat01-test" })}`,
    encryptionKeyId: "k-test",
    payloadSha256: "abc",
    credentialRevision: 1,
    metadata: {},
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
    updatedAt: new Date("2026-06-01T00:00:00.000Z"),
    lastUsedAt: null,
    lastSyncedAt: null,
    invalidAt: null,
    archivedAt: null,
    ...overrides,
  });

const connectedAccountRepoStub = (accounts: readonly ConnectedAccount[]) => ({
  getById: vi.fn((id: string) =>
    Effect.succeed(
      accounts
        .filter((account) => account.id === id)
        .map((account) => ({ ...account, isDefault: false }))[0],
    ),
  ),
  updateSyncState: vi.fn((_input: UpdateConnectedAccountSyncStateInput) =>
    Effect.succeed(accounts[0]),
  ),
});

const provideAccounts = (
  stub: Partial<
    ConnectedAccountRepoService &
      ConnectedAccountSyncRepoService &
      ConnectedAccountBindingRepoService
  >,
) =>
  Layer.mergeAll(
    Layer.succeed(ConnectedAccountRepo, fakeService(stub)),
    Layer.succeed(ConnectedAccountSyncRepo, fakeService(stub)),
    Layer.succeed(ConnectedAccountBindingRepo, fakeService(stub)),
  );

const createBlueprint = (credentialRefs: NewWorkspace["runtime"]["credentialRefs"]): NewWorkspace =>
  Schema.decodeUnknownSync(newWorkspaceSchema)({
    sources: { workspace: { url: "https://github.com/example/repo.git" } },
    harness: { id: "opencode" },
    runtime: { credentialRefs },
  });

describe("resolveCredentialInjections", () => {
  it.effect("returns an empty plan when the blueprint carries no credential refs", () => {
    const accounts = connectedAccountRepoStub([]);

    return Effect.gen(function* () {
      const resolved = yield* resolveCredentialInjections({
        blueprint: createBlueprint([]),
        // No cipher configured is fine when nothing needs decrypting.
        credentialCipher: undefined,
      });

      expect(resolved).toEqual({
        credentialVersions: [],
        injections: [],
        launchCredentialInjections: [],
      });
      expect(accounts.getById).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect(
    "fails loudly when refs are present but SEALANT_CREDENTIALS_KEY is unconfigured",
    () => {
      const accounts = connectedAccountRepoStub([createAccount()]);

      return Effect.gen(function* () {
        const error = yield* resolveCredentialInjections({
          blueprint: createBlueprint([{ provider: "claude", ref: "connected-account:cacc_1" }]),
          credentialCipher: undefined,
        }).pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceBuildJobProcessingError);
        expect(error.errorCode).toBe("credentials-key-unconfigured");
        expect(error.message).toContain("SEALANT_CREDENTIALS_KEY");
        expect(accounts.getById).not.toHaveBeenCalled();
      }).pipe(Effect.provide(provideAccounts(accounts)));
    },
  );

  it.effect("fails naming provider and ref when the account does not exist", () => {
    const accounts = connectedAccountRepoStub([]);

    return Effect.gen(function* () {
      const error = yield* resolveCredentialInjections({
        blueprint: createBlueprint([{ provider: "claude", ref: "connected-account:cacc_missing" }]),
        credentialCipher: fakeCipher,
      }).pipe(Effect.flip);

      expect(error.errorCode).toBe("connected-account-unavailable");
      expect(error.message).toContain("connected-account:cacc_missing");
      expect(error.message).toContain("claude");
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("treats archived accounts as unavailable", () => {
    const accounts = connectedAccountRepoStub([
      createAccount({ status: "archived", archivedAt: new Date() }),
    ]);

    return Effect.gen(function* () {
      const error = yield* resolveCredentialInjections({
        blueprint: createBlueprint([{ provider: "claude", ref: "connected-account:cacc_1" }]),
        credentialCipher: fakeCipher,
      }).pipe(Effect.flip);

      expect(error.errorCode).toBe("connected-account-unavailable");
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("fails with a reconnect message when the account is marked invalid", () => {
    const accounts = connectedAccountRepoStub([
      createAccount({ status: "invalid", invalidAt: new Date() }),
    ]);

    return Effect.gen(function* () {
      const error = yield* resolveCredentialInjections({
        blueprint: createBlueprint([{ provider: "claude", ref: "connected-account:cacc_1" }]),
        credentialCipher: fakeCipher,
      }).pipe(Effect.flip);

      expect(error.errorCode).toBe("connected-account-invalid");
      expect(error.message).toContain("Reconnect");
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("fails when the ref is not a connected-account ref", () => {
    const accounts = connectedAccountRepoStub([createAccount()]);

    return Effect.gen(function* () {
      const error = yield* resolveCredentialInjections({
        blueprint: createBlueprint([{ provider: "claude", ref: "not-a-ref" }]),
        credentialCipher: fakeCipher,
      }).pipe(Effect.flip);

      expect(error.errorCode).toBe("connected-account-ref-invalid");
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("resolves env + file injections across providers and stamps last_used_at", () => {
    const codexAuthJson = JSON.stringify({
      tokens: { refresh_token: "rt-1" },
      last_refresh: "2026-07-01T00:00:00.000Z",
    });
    const claudeCredentialsJson = JSON.stringify({
      claudeAiOauth: { accessToken: "sk-ant-oat01-session", expiresAt: 1_750_000_000_000 },
    });
    const accounts = connectedAccountRepoStub([
      createAccount(),
      createAccount({
        id: "cacc_claude_session",
        kind: "credentials-json",
        encryptedPayload: `sealed:${JSON.stringify({ credentialsJson: claudeCredentialsJson })}`,
        metadata: { expiresAt: 1_750_000_000_000 },
      }),
      createAccount({
        id: "cacc_codex",
        provider: "codex",
        kind: "auth-json",
        encryptedPayload: `sealed:${JSON.stringify({ authJson: codexAuthJson })}`,
        metadata: { lastRefresh: "2026-06-30T00:00:00.000Z" },
      }),
      createAccount({
        id: "cacc_github",
        provider: "github",
        kind: "gh-cli-token",
        encryptedPayload: `sealed:${JSON.stringify({ token: "gho_test" })}`,
      }),
    ]);

    return Effect.gen(function* () {
      const resolved = yield* resolveCredentialInjections({
        blueprint: createBlueprint([
          { provider: "claude", ref: "connected-account:cacc_1" },
          { provider: "claude", ref: "connected-account:cacc_claude_session" },
          { provider: "codex", ref: "connected-account:cacc_codex" },
          { provider: "github", ref: "connected-account:cacc_github" },
        ]),
        credentialCipher: fakeCipher,
      });

      expect(resolved.injections).toEqual([
        { kind: "env", key: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-test" },
        // The session-file claude shape becomes a FILE injection, not the env var.
        {
          kind: "file",
          path: "$HOME/.claude/.credentials.json",
          contentBase64: Buffer.from(claudeCredentialsCopy(claudeCredentialsJson), "utf8").toString(
            "base64",
          ),
          mode: "600",
        },
        {
          kind: "file",
          path: "$HOME/.codex/auth.json",
          contentBase64: Buffer.from(codexAuthJsonCopy(codexAuthJson), "utf8").toString("base64"),
          mode: "600",
        },
        { kind: "env", key: "GITHUB_TOKEN", value: "gho_test" },
        { kind: "env", key: "GH_TOKEN", value: "gho_test" },
      ]);
      // Launch-time injection shapes, persisted so a refreshed copy is pushed only where THIS
      // workspace was seeded with a file (an env-injected claude token never gets one).
      expect(resolved.launchCredentialInjections).toEqual([
        {
          provider: "claude",
          connectedAccountId: "cacc_1",
          injection: "env",
          login: "subscription",
        },
        {
          provider: "claude",
          connectedAccountId: "cacc_claude_session",
          injection: "file",
          copy: true,
          login: "subscription",
        },
        {
          provider: "codex",
          connectedAccountId: "cacc_codex",
          injection: "file",
          copy: true,
          login: "subscription",
        },
        { provider: "github", connectedAccountId: "cacc_github", injection: "env" },
      ]);
      expect(accounts.updateSyncState).toHaveBeenCalledTimes(4);
      expect(accounts.updateSyncState).toHaveBeenCalledWith(
        expect.objectContaining({ id: "cacc_1", lastUsedAt: expect.any(Date) }),
      );
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("does not fail the launch when the last_used_at bookkeeping write fails", () => {
    const accounts = {
      getById: vi.fn((_id: string) => Effect.succeed({ ...createAccount(), isDefault: false })),
      updateSyncState: vi.fn((_input: unknown) =>
        Effect.fail(
          new ConnectedAccountRepoUnexpectedError({
            operation: "updateSyncState",
            message: "db hiccup",
            cause: new Error("db hiccup"),
          }),
        ),
      ),
    };

    return Effect.gen(function* () {
      const resolved = yield* resolveCredentialInjections({
        blueprint: createBlueprint([{ provider: "claude", ref: "connected-account:cacc_1" }]),
        credentialCipher: fakeCipher,
      });

      expect(resolved.injections).toHaveLength(1);
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("fails when the decrypted payload is not the provider shape", () => {
    const accounts = connectedAccountRepoStub([
      createAccount({
        encryptedPayload: `sealed:${JSON.stringify({ token: "not-a-claude-token" })}`,
      }),
    ]);

    return Effect.gen(function* () {
      const error = yield* resolveCredentialInjections({
        blueprint: createBlueprint([{ provider: "claude", ref: "connected-account:cacc_1" }]),
        credentialCipher: fakeCipher,
      }).pipe(Effect.flip);

      expect(error.errorCode).toBe("connected-account-payload-invalid");
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });
});

describe("resolveCredentialInjections into a credentialsHome", () => {
  const home = { path: "/home/m4lice000", uid: 40001, gid: 40000 };

  it.effect("writes every login as a file in the home, GitHub as hosts.yml, nothing as env", () => {
    const claude = createAccount({
      id: "cacc_claude",
      encryptedPayload: `sealed:${JSON.stringify({ token: "sk-ant-oat01-alice" })}`,
    });
    const codex = createAccount({
      id: "cacc_codex",
      provider: "codex",
      kind: "auth-json",
      credentialRevision: 3,
      encryptedPayload: `sealed:${JSON.stringify({
        authJson: JSON.stringify({ tokens: { access_token: "at", refresh_token: "rt" } }),
      })}`,
    });
    const github = createAccount({
      id: "cacc_github",
      provider: "github",
      kind: "gh-cli-token",
      encryptedPayload: `sealed:${JSON.stringify({ token: "gho_alice" })}`,
      metadata: { login: "alice-gh" },
    });
    const accounts = connectedAccountRepoStub([claude, codex, github]);
    const blueprint = Schema.decodeUnknownSync(newWorkspaceSchema)({
      sources: { workspace: { url: "https://github.com/example/repo.git" } },
      harness: { id: "opencode" },
      runtime: {
        credentialsHome: home,
        credentialRefs: [
          { provider: "claude", ref: "connected-account:cacc_claude" },
          { provider: "codex", ref: "connected-account:cacc_codex" },
          { provider: "github", ref: "connected-account:cacc_github" },
        ],
      },
    });

    return Effect.gen(function* () {
      const resolved = yield* resolveCredentialInjections({
        blueprint,
        credentialCipher: fakeCipher,
      });

      expect(resolved.injections.every((injection) => injection.kind === "file")).toBe(true);
      expect(
        resolved.injections.map((injection) => (injection.kind === "file" ? injection.path : "")),
      ).toEqual([
        "/home/m4lice000/.claude/.credentials.json",
        "/home/m4lice000/.codex/auth.json",
        "/home/m4lice000/.config/gh/hosts.yml",
      ]);
      const hostsYml = resolved.injections[2];
      expect(
        hostsYml?.kind === "file" ? Buffer.from(hostsYml.contentBase64, "base64").toString() : "",
      ).toBe(
        'github.com:\n    oauth_token: "gho_alice"\n    git_protocol: https\n    user: "alice-gh"\n',
      );
      expect(resolved.launchCredentialInjections).toEqual([
        {
          provider: "claude",
          connectedAccountId: "cacc_claude",
          injection: "file",
          copy: true,
          home: "/home/m4lice000",
          placed: { login: { kind: "subscription" }, revision: 1 },
          login: "subscription",
        },
        {
          provider: "codex",
          connectedAccountId: "cacc_codex",
          injection: "file",
          copy: true,
          home: "/home/m4lice000",
          placed: { login: { kind: "subscription" }, revision: 3 },
          login: "subscription",
        },
        {
          provider: "github",
          connectedAccountId: "cacc_github",
          injection: "file",
          home: "/home/m4lice000",
          placed: { login: { kind: "subscription" }, revision: 1 },
        },
      ]);
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });
});

const fileContent = (injection: CredentialInjection | undefined) =>
  injection?.kind === "file"
    ? Buffer.from(injection.contentBase64, "base64").toString("utf8")
    : undefined;

describe("resolveCredentialInjections with an API key", () => {
  const home = { path: "/home/m4lice000", uid: 40001, gid: 40000 };
  const codexKey = "sk-proj-FAKEcodexkeyforthetests0000wxyz";
  const officialFile = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: codexKey });

  const codexKeyAccount = (payload: unknown) =>
    createAccount({
      id: "cacc_codex_key",
      provider: "codex",
      kind: "api-key",
      encryptedPayload: `sealed:${JSON.stringify(payload)}`,
    });
  const launch = (
    account: ConnectedAccount,
    provider: "claude" | "codex",
    credentialsHome?: typeof home,
  ) =>
    resolveCredentialInjections({
      blueprint: Schema.decodeUnknownSync(newWorkspaceSchema)({
        sources: { workspace: { url: "https://github.com/example/repo.git" } },
        harness: { id: "opencode" },
        runtime: {
          ...(credentialsHome === undefined ? {} : { credentialsHome }),
          credentialRefs: [{ provider, ref: `connected-account:${account.id}` }],
        },
      }),
      credentialCipher: fakeCipher,
    }).pipe(Effect.provide(provideAccounts(connectedAccountRepoStub([account]))));

  it.effect(
    "writes a Codex key as Codex's own key file, at $HOME and in a home, never as env",
    () =>
      Effect.gen(function* () {
        const atHome = yield* launch(codexKeyAccount({ apiKey: codexKey }), "codex");
        expect(atHome.injections).toEqual([
          expect.objectContaining({ kind: "file", path: "$HOME/.codex/auth.json", mode: "600" }),
        ]);
        expect(fileContent(atHome.injections[0])).toBe(officialFile);
        expect(atHome.launchCredentialInjections).toEqual([
          {
            provider: "codex",
            connectedAccountId: "cacc_codex_key",
            injection: "file",
            copy: true,
            login: "api-key",
          },
        ]);

        const inHome = yield* launch(codexKeyAccount({ apiKey: codexKey }), "codex", home);
        expect(inHome.injections).toEqual([
          expect.objectContaining({ kind: "file", path: `${home.path}/.codex/auth.json` }),
        ]);
        expect(fileContent(inHome.injections[0])).toBe(officialFile);
      }),
  );

  it.effect("writes a key-only auth.json stored before keys had a payload as the same file", () =>
    Effect.gen(function* () {
      const resolved = yield* launch(
        codexKeyAccount({
          authJson: JSON.stringify({ OPENAI_API_KEY: codexKey, tokens: null, last_refresh: null }),
        }),
        "codex",
      );
      expect(fileContent(resolved.injections[0])).toBe(officialFile);
      expect(resolved.launchCredentialInjections[0]?.login).toBe("api-key");
    }),
  );

  it.effect(
    "places an auth.json whose key Sealant refuses as it always did, and records it as a key",
    () =>
      Effect.gen(function* () {
        const authJson = JSON.stringify({
          OPENAI_API_KEY: "sk-ant-api03-FAKEunderthewrongprovider",
        });
        const resolved = yield* launch(codexKeyAccount({ authJson }), "codex");
        expect(fileContent(resolved.injections[0])).toBe(codexAuthJsonCopy(authJson));
        expect(resolved.launchCredentialInjections[0]?.login).toBe("api-key");
      }),
  );

  it.effect("places an auth.json whose auth_mode says chatgpt as a subscription", () =>
    Effect.gen(function* () {
      const authJson = JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: codexKey });
      const resolved = yield* launch(codexKeyAccount({ authJson }), "codex");
      expect(fileContent(resolved.injections[0])).toBe(codexAuthJsonCopy(authJson));
      expect(resolved.launchCredentialInjections[0]?.login).toBe("subscription");
    }),
  );

  it.effect("refuses a Codex key on an endpoint, at $HOME and in a home, with words", () =>
    Effect.gen(function* () {
      const onEndpoint = codexKeyAccount({
        apiKey: codexKey,
        baseUrl: "https://gateway.example.test/v1",
      });
      for (const credentialsHome of [undefined, home]) {
        const error = yield* launch(onEndpoint, "codex", credentialsHome).pipe(Effect.flip);
        expect(error.errorCode).toBe("connected-account-unsupported");
        expect(error.message).toContain("custom endpoint");
      }
    }),
  );

  it.effect("refuses a Claude key, at $HOME and in a home, with words", () =>
    Effect.gen(function* () {
      const claudeKey = createAccount({
        id: "cacc_claude_key",
        kind: "api-key",
        encryptedPayload: `sealed:${JSON.stringify({ apiKey: "sk-ant-api03-FAKEclaudekeyforthetests000000wxyz" })}`,
      });
      for (const credentialsHome of [undefined, home]) {
        const error = yield* launch(claudeKey, "claude", credentialsHome).pipe(Effect.flip);
        expect(error.errorCode).toBe("connected-account-unsupported");
        expect(error.message).toContain("only through a credentials put into a person's home");
      }
    }),
  );
});

/** An Antigravity login as `agy` writes it, its refresh token included. */
const antigravityToken = (refreshToken: string) =>
  JSON.stringify({
    token: {
      access_token: `ya29.${refreshToken}`,
      refresh_token: refreshToken,
      expiry: "2026-12-23T12:00:00.000Z",
    },
  });

describe("resolveCredentialInjections for an Antigravity login about to expire", () => {
  const antigravityAccount = (overrides: Partial<ConnectedAccount> = {}) =>
    createAccount({
      provider: "antigravity",
      kind: "antigravity-token",
      encryptedPayload: `sealed:${JSON.stringify({ tokenJson: antigravityToken("rt-stale") })}`,
      ...overrides,
    });
  const blueprint = createBlueprint([{ provider: "antigravity", ref: "connected-account:cacc_1" }]);
  /** The store, which the refresher replaces the account in, as a refresh or a refusal does. */
  const store = (refreshed: ConnectedAccount) => {
    const rows = [antigravityAccount()];
    const refreshAntigravityLogin = vi.fn((_account: ConnectedAccount) =>
      Effect.sync(() => {
        rows[0] = refreshed;
      }),
    );
    return { accounts: connectedAccountRepoStub(rows), refreshAntigravityLogin };
  };

  it.effect("is refreshed before it is planned, and the launch gets the refreshed copy", () => {
    const { accounts, refreshAntigravityLogin } = store(
      antigravityAccount({
        encryptedPayload: `sealed:${JSON.stringify({ tokenJson: antigravityToken("rt-fresh") })}`,
        credentialRevision: 2,
      }),
    );

    return Effect.gen(function* () {
      const resolved = yield* resolveCredentialInjections({
        blueprint,
        credentialCipher: fakeCipher,
        refreshAntigravityLogin,
      });

      expect(refreshAntigravityLogin).toHaveBeenCalledOnce();
      const files = resolved.injections.filter((injection) => injection.kind === "file");
      expect(
        files.map((file) => Buffer.from(file.contentBase64, "base64").toString("utf8")),
      ).toEqual([antigravityTokenCopy(antigravityToken("rt-fresh"))]);
      expect(resolved.credentialVersions).toEqual([{ id: "cacc_1", version: "2" }]);
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("fails the launch when its refresh was refused", () => {
    const { accounts, refreshAntigravityLogin } = store(
      antigravityAccount({ status: "invalid", invalidAt: new Date() }),
    );

    return Effect.gen(function* () {
      const error = yield* resolveCredentialInjections({
        blueprint,
        credentialCipher: fakeCipher,
        refreshAntigravityLogin,
      }).pipe(Effect.flip);

      expect(error.errorCode).toBe("connected-account-invalid");
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });
});

for (const [provider, key, path] of [
  ["pi", "openai-codex", ".pi/agent/auth.json"],
  ["opencode", "openai", ".local/share/opencode/auth.json"],
] as const) {
  it.effect(`launches with a non-refreshable ${provider} file`, () => {
    const entry = {
      type: "oauth",
      access: "access",
      refresh: "refresh",
      expires: 1_900_000_000_000,
      accountId: "acct",
    };
    const row = createAccount({
      provider,
      kind: `${provider}-auth-json`,
      encryptedPayload: `sealed:${JSON.stringify({ authJson: JSON.stringify({ [key]: entry }) })}`,
    });
    return Effect.gen(function* () {
      const plan = yield* resolveCredentialInjections({
        credentialCipher: fakeCipher,
        blueprint: createBlueprint([{ provider, ref: "connected-account:cacc_1" }]),
      });
      expect(plan.launchCredentialInjections).toEqual([
        {
          provider,
          connectedAccountId: row.id,
          injection: "file",
          copy: true,
          login: "subscription",
        },
      ]);
      const file = plan.injections[0];
      if (file?.kind !== "file") throw new Error("Missing file");
      expect(file.path).toBe(`$HOME/${path}`);
      expect(JSON.parse(Buffer.from(file.contentBase64, "base64").toString())).toEqual({
        [key]: { ...entry, refresh: "sealant-copy-cannot-refresh" },
      });
    }).pipe(Effect.provide(provideAccounts(connectedAccountRepoStub([row]))));
  });
}
