import { describe, expect, it, vi } from "@effect/vitest";
import type { CredentialCipherService } from "@sealant/credentials";
import { sha256Hex } from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  type ConnectedAccount,
  type ConnectedAccountRepoService,
  type ReplaceConnectedAccountPayloadInput,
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

import {
  persistClaudeCredentialsIfNewer,
  syncBackClaudeCredentials,
} from "./claude-credentials-sync-back.js";

const fakeCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

const credentialsJsonWithExpiry = (expiresAt: number): string =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: "sk-ant-oat01-rotated-wxyz",
      refreshToken: "sk-ant-ort01-rotated",
      expiresAt,
      scopes: ["user:inference"],
      subscriptionType: "max",
    },
  });

const STORED_EXPIRES_AT = 1_750_000_000_000;

const storedFilePayload = (expiresAt: number = STORED_EXPIRES_AT): string =>
  `sealed:${JSON.stringify({ credentialsJson: credentialsJsonWithExpiry(expiresAt) })}`;

const createClaudeAccount = (overrides: Partial<ConnectedAccount> = {}): ConnectedAccount =>
  connectedAccountRow({
    id: "cacc_claude",
    ownerUserId: "usr_1",
    provider: "claude",
    name: "default",
    kind: "credentials-json",
    status: "active",
    encryptedPayload: storedFilePayload(),
    encryptionKeyId: "k-test",
    payloadSha256: "old-sha",
    metadata: { expiresAt: STORED_EXPIRES_AT, subscriptionType: "max", tokenSuffix: "wxyz" },
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
    updatedAt: new Date("2026-06-01T00:00:00.000Z"),
    lastUsedAt: null,
    lastSyncedAt: null,
    invalidAt: null,
    archivedAt: null,
    ...overrides,
  });

const connectedAccountRepoStub = (account: ConnectedAccount | undefined) => ({
  getById: vi.fn((_id: string) =>
    Effect.succeed(account === undefined ? undefined : { ...account, isDefault: false }),
  ),
  replacePayload: vi.fn((_input: ReplaceConnectedAccountPayloadInput) => Effect.succeed(account)),
  updateSyncState: vi.fn((_input: UpdateConnectedAccountSyncStateInput) => Effect.succeed(account)),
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

const claudeBlueprint: NewWorkspace = Schema.decodeUnknownSync(newWorkspaceSchema)({
  sources: { workspace: { url: "https://github.com/example/repo.git" } },
  harness: { id: "opencode" },
  runtime: { credentialRefs: [{ provider: "claude", ref: "connected-account:cacc_claude" }] },
});

const noClaudeBlueprint: NewWorkspace = Schema.decodeUnknownSync(newWorkspaceSchema)({
  sources: { workspace: { url: "https://github.com/example/repo.git" } },
  harness: { id: "opencode" },
});

/*
The pure freshness guards (isNewerClaudeCredentials, isPlausibleClaudeExpiry,
readStoredClaudeExpiresAt) moved to @sealant/credentials — their unit tests live in
packages/credentials/src/claude-session.test.ts. Here we test the shared persist core and the
workspace sync-back orchestration on top of it.
*/

describe("persistClaudeCredentialsIfNewer", () => {
  const persist = (input: {
    readonly accounts: Partial<
      ConnectedAccountRepoService &
        ConnectedAccountSyncRepoService &
        ConnectedAccountBindingRepoService
    >;
    readonly observed: string;
  }) =>
    persistClaudeCredentialsIfNewer({
      connectedAccountId: "cacc_claude",
      observedCredentialsJson: input.observed,
      credentialCipher: fakeCipher,
      source: "test",
      sourceRevision: "unknown",
    }).pipe(Effect.provide(provideAccounts(input.accounts)));

  it.effect("returns synced and writes when the observed file is strictly newer", () =>
    Effect.gen(function* () {
      const accounts = connectedAccountRepoStub(createClaudeAccount());
      const outcome = yield* persist({
        accounts,
        observed: credentialsJsonWithExpiry(STORED_EXPIRES_AT + 1_000),
      });
      expect(outcome).toBe("synced");
      expect(accounts.replacePayload).toHaveBeenCalledOnce();
      expect(accounts.updateSyncState).toHaveBeenCalledOnce();
    }),
  );

  /**
   * A workspace's Claude Code writes the whole document it knows how to write, so a rotation can
   * hand back an `mcpOAuth` section that was never stored. It must not be persisted: those refresh
   * tokens belong to the machine that authorized those MCP servers (Mend's ADR 0005).
   */
  it.effect("drops an mcpOAuth section the rotated file brought back", () =>
    Effect.gen(function* () {
      const accounts = connectedAccountRepoStub(createClaudeAccount());
      const rotated = JSON.stringify({
        claudeAiOauth: {
          accessToken: "sk-ant-oat01-rotated-wxyz",
          refreshToken: "sk-ant-ort01-rotated",
          expiresAt: STORED_EXPIRES_AT + 1_000,
          subscriptionType: "max",
        },
        mcpOAuth: { "figma:https://figma.com": { refreshToken: "figma-refresh" } },
      });
      expect(yield* persist({ accounts, observed: rotated })).toBe("synced");
      const written = accounts.replacePayload.mock.calls[0]?.[0];
      expect(written?.encryptedPayload).not.toContain("figma-refresh");
      expect(written?.encryptedPayload).toContain("sk-ant-ort01-rotated");
    }),
  );

  it.effect("returns skipped-not-newer for equal or older files, without writing", () =>
    Effect.gen(function* () {
      const accounts = connectedAccountRepoStub(createClaudeAccount());
      expect(
        yield* persist({ accounts, observed: credentialsJsonWithExpiry(STORED_EXPIRES_AT) }),
      ).toBe("skipped-not-newer");
      expect(
        yield* persist({
          accounts,
          observed: credentialsJsonWithExpiry(STORED_EXPIRES_AT - 1_000),
        }),
      ).toBe("skipped-not-newer");
      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }),
  );

  it.effect("returns skipped-copy for a file with no refresh token, even when it is newer", () =>
    Effect.gen(function* () {
      const accounts = connectedAccountRepoStub(createClaudeAccount());
      const copy = JSON.stringify({
        claudeAiOauth: {
          accessToken: "sk-ant-oat01-copy",
          expiresAt: STORED_EXPIRES_AT + 60_000,
          subscriptionType: "max",
        },
      });
      expect(yield* persist({ accounts, observed: copy })).toBe("skipped-copy");
      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }),
  );

  it.effect("returns skipped-invalid-file for unparseable content", () =>
    Effect.gen(function* () {
      const accounts = connectedAccountRepoStub(createClaudeAccount());
      expect(yield* persist({ accounts, observed: "{ this is not json" })).toBe(
        "skipped-invalid-file",
      );
      expect(accounts.getById).not.toHaveBeenCalled();
    }),
  );

  it.effect("returns skipped-implausible-expiry for sentinel expiries (30-day belt)", () =>
    Effect.gen(function* () {
      const accounts = connectedAccountRepoStub(createClaudeAccount());
      expect(
        yield* persist({ accounts, observed: credentialsJsonWithExpiry(9_999_999_999_999) }),
      ).toBe("skipped-implausible-expiry");
      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }),
  );

  it.effect("returns skipped-not-session-file for setup-token accounts (never converted)", () =>
    Effect.gen(function* () {
      const accounts = connectedAccountRepoStub(
        createClaudeAccount({
          kind: "oauth-token",
          encryptedPayload: `sealed:${JSON.stringify({ token: "sk-ant-oat01-test" })}`,
          metadata: { tokenSuffix: "test" },
        }),
      );
      expect(
        yield* persist({
          accounts,
          observed: credentialsJsonWithExpiry(STORED_EXPIRES_AT + 1_000),
        }),
      ).toBe("skipped-not-session-file");
      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }),
  );

  it.effect("returns skipped-account-unavailable for archived accounts", () =>
    Effect.gen(function* () {
      const accounts = connectedAccountRepoStub(createClaudeAccount({ archivedAt: new Date() }));
      expect(
        yield* persist({
          accounts,
          observed: credentialsJsonWithExpiry(STORED_EXPIRES_AT + 1_000),
        }),
      ).toBe("skipped-account-unavailable");
      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }),
  );

  it.effect("returns failed (never throws) when the repo write fails", () =>
    Effect.gen(function* () {
      const accounts = {
        getById: vi.fn((_id: string) =>
          Effect.succeed({ ...createClaudeAccount(), isDefault: false }),
        ),
        replacePayload: vi.fn((_input: unknown) =>
          Effect.fail(
            new ConnectedAccountRepoUnexpectedError({
              operation: "replacePayload",
              message: "db down",
              cause: new Error("db down"),
            }),
          ),
        ),
        updateSyncState: vi.fn((_input: unknown) => Effect.succeed(undefined)),
      };
      expect(
        yield* persist({
          accounts,
          observed: credentialsJsonWithExpiry(STORED_EXPIRES_AT + 1_000),
        }),
      ).toBe("failed");
      expect(accounts.updateSyncState).not.toHaveBeenCalled();
    }),
  );
});

describe("syncBackClaudeCredentials", () => {
  it.effect(
    "persists a strictly newer .credentials.json with merged metadata and sync bookkeeping",
    () => {
      const accounts = connectedAccountRepoStub(createClaudeAccount());
      const rotated = credentialsJsonWithExpiry(STORED_EXPIRES_AT + 1_000);

      return Effect.gen(function* () {
        yield* syncBackClaudeCredentials({
          blueprint: claudeBlueprint,
          launchFileInjectedAccountIds: ["cacc_claude"],
          credentialCipher: fakeCipher,
          readCredentialsJson: () => Effect.succeed(rotated),
        });

        const expectedPlaintext = JSON.stringify({ credentialsJson: rotated });
        expect(accounts.replacePayload).toHaveBeenCalledWith({
          id: "cacc_claude",
          kind: "credentials-json",
          encryptedPayload: `sealed:${expectedPlaintext}`,
          encryptionKeyId: "k-test",
          payloadSha256: sha256Hex(expectedPlaintext),
          // A stored account always carries its revision, and the write is fenced on it.
          expectedRevision: 1,
          metadata: expect.objectContaining({
            expiresAt: STORED_EXPIRES_AT + 1_000,
            subscriptionType: "max",
            tokenSuffix: "wxyz",
          }),
        });
        expect(accounts.updateSyncState).toHaveBeenCalledWith(
          expect.objectContaining({ id: "cacc_claude", lastSyncedAt: expect.any(Date) }),
        );
      }).pipe(Effect.provide(provideAccounts(accounts)));
    },
  );

  it.effect("never writes when the observed expiry is equal to the stored one", () => {
    const accounts = connectedAccountRepoStub(createClaudeAccount());

    return Effect.gen(function* () {
      yield* syncBackClaudeCredentials({
        blueprint: claudeBlueprint,
        launchFileInjectedAccountIds: ["cacc_claude"],
        credentialCipher: fakeCipher,
        readCredentialsJson: () => Effect.succeed(credentialsJsonWithExpiry(STORED_EXPIRES_AT)),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
      expect(accounts.updateSyncState).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("never writes when the observed expiry is older than the stored one", () => {
    const accounts = connectedAccountRepoStub(createClaudeAccount());

    return Effect.gen(function* () {
      yield* syncBackClaudeCredentials({
        blueprint: claudeBlueprint,
        launchFileInjectedAccountIds: ["cacc_claude"],
        credentialCipher: fakeCipher,
        readCredentialsJson: () =>
          Effect.succeed(credentialsJsonWithExpiry(STORED_EXPIRES_AT - 1_000)),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("skips setup-token accounts entirely (shape-dispatched, never converted)", () => {
    const accounts = connectedAccountRepoStub(
      createClaudeAccount({
        kind: "oauth-token",
        encryptedPayload: `sealed:${JSON.stringify({ token: "sk-ant-oat01-test" })}`,
        metadata: { tokenSuffix: "test" },
      }),
    );

    return Effect.gen(function* () {
      yield* syncBackClaudeCredentials({
        blueprint: claudeBlueprint,
        launchFileInjectedAccountIds: ["cacc_claude"],
        credentialCipher: fakeCipher,
        readCredentialsJson: () =>
          Effect.succeed(credentialsJsonWithExpiry(STORED_EXPIRES_AT + 1_000)),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
      expect(accounts.updateSyncState).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect(
    "never touches an env-injected workspace: no exec, no repo reads (launch-shape gate)",
    () => {
      const accounts = connectedAccountRepoStub(createClaudeAccount());
      const readCredentialsJson = vi.fn(() =>
        Effect.succeed(credentialsJsonWithExpiry(STORED_EXPIRES_AT + 1_000)),
      );

      return Effect.gen(function* () {
        // The blueprint carries a claude ref, but the account was ENV-injected at launch (e.g. a
        // setup-token workspace whose account was reconnected token→file mid-run). The container
        // file — possibly harness-fabricated — must never be read, let alone synced.
        yield* syncBackClaudeCredentials({
          blueprint: claudeBlueprint,
          launchFileInjectedAccountIds: [],
          credentialCipher: fakeCipher,
          readCredentialsJson,
        });

        expect(readCredentialsJson).not.toHaveBeenCalled();
        expect(accounts.getById).not.toHaveBeenCalled();
        expect(accounts.replacePayload).not.toHaveBeenCalled();
      }).pipe(Effect.provide(provideAccounts(accounts)));
    },
  );

  it.effect("only syncs the accounts that were file-injected at launch", () => {
    const accounts = connectedAccountRepoStub(createClaudeAccount());
    const readCredentialsJson = vi.fn(() =>
      Effect.succeed(credentialsJsonWithExpiry(STORED_EXPIRES_AT + 1_000)),
    );

    return Effect.gen(function* () {
      yield* syncBackClaudeCredentials({
        blueprint: claudeBlueprint,
        launchFileInjectedAccountIds: ["cacc_other"],
        credentialCipher: fakeCipher,
        readCredentialsJson,
      });

      expect(readCredentialsJson).not.toHaveBeenCalled();
      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("rejects a sentinel expiresAt more than 30 days in the future", () => {
    const accounts = connectedAccountRepoStub(createClaudeAccount());

    return Effect.gen(function* () {
      // Strictly newer than the stored copy, so it would pass newest-wins — but implausibly far
      // in the future (a fabricated file), so the plausibility belt must reject it.
      yield* syncBackClaudeCredentials({
        blueprint: claudeBlueprint,
        launchFileInjectedAccountIds: ["cacc_claude"],
        credentialCipher: fakeCipher,
        readCredentialsJson: () => Effect.succeed(credentialsJsonWithExpiry(9_999_999_999_999)),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
      expect(accounts.updateSyncState).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("skips (with a warning, not a failure) when the file cannot be read", () => {
    const accounts = connectedAccountRepoStub(createClaudeAccount());

    return Effect.gen(function* () {
      yield* syncBackClaudeCredentials({
        blueprint: claudeBlueprint,
        launchFileInjectedAccountIds: ["cacc_claude"],
        credentialCipher: fakeCipher,
        readCredentialsJson: () => Effect.fail(new Error("container is gone")),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("skips when the observed .credentials.json is invalid", () => {
    const accounts = connectedAccountRepoStub(createClaudeAccount());

    return Effect.gen(function* () {
      yield* syncBackClaudeCredentials({
        blueprint: claudeBlueprint,
        launchFileInjectedAccountIds: ["cacc_claude"],
        credentialCipher: fakeCipher,
        readCredentialsJson: () => Effect.succeed("{ this is not json"),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("no-ops without touching the repo when the blueprint has no claude ref", () => {
    const accounts = connectedAccountRepoStub(createClaudeAccount());
    const readCredentialsJson = vi.fn(() =>
      Effect.succeed(credentialsJsonWithExpiry(STORED_EXPIRES_AT + 1_000)),
    );

    return Effect.gen(function* () {
      yield* syncBackClaudeCredentials({
        blueprint: noClaudeBlueprint,
        launchFileInjectedAccountIds: ["cacc_claude"],
        credentialCipher: fakeCipher,
        readCredentialsJson,
      });

      expect(readCredentialsJson).not.toHaveBeenCalled();
      expect(accounts.getById).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("skips when the connected account has been archived since launch", () => {
    const accounts = connectedAccountRepoStub(createClaudeAccount({ archivedAt: new Date() }));

    return Effect.gen(function* () {
      yield* syncBackClaudeCredentials({
        blueprint: claudeBlueprint,
        launchFileInjectedAccountIds: ["cacc_claude"],
        credentialCipher: fakeCipher,
        readCredentialsJson: () =>
          Effect.succeed(credentialsJsonWithExpiry(STORED_EXPIRES_AT + 1_000)),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("degrades to a warning when the repo write fails", () => {
    const accounts = {
      getById: vi.fn((_id: string) =>
        Effect.succeed({ ...createClaudeAccount(), isDefault: false }),
      ),
      replacePayload: vi.fn((_input: unknown) =>
        Effect.fail(
          new ConnectedAccountRepoUnexpectedError({
            operation: "replacePayload",
            message: "db down",
            cause: new Error("db down"),
          }),
        ),
      ),
      updateSyncState: vi.fn((_input: unknown) => Effect.succeed(undefined)),
    };

    return Effect.gen(function* () {
      // Must not fail even though replacePayload does.
      yield* syncBackClaudeCredentials({
        blueprint: claudeBlueprint,
        launchFileInjectedAccountIds: ["cacc_claude"],
        credentialCipher: fakeCipher,
        readCredentialsJson: () =>
          Effect.succeed(credentialsJsonWithExpiry(STORED_EXPIRES_AT + 1_000)),
      });

      expect(accounts.updateSyncState).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });
});
