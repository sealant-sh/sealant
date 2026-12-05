import { describe, expect, it } from "@effect/vitest";
import type { CredentialCipherService } from "@sealant/credentials";
import { CODEX_COPY_REFRESH_TOKEN, sha256Hex } from "@sealant/credentials";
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
import { vi } from "vitest";

import {
  isNewerCodexAuthRefresh,
  persistCodexAuthJsonIfNewer,
  syncBackCodexAuthJson,
} from "./codex-auth-sync-back.js";

const fakeCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

const createCodexAccount = (overrides: Partial<ConnectedAccount> = {}): ConnectedAccount =>
  connectedAccountRow({
    id: "cacc_codex",
    ownerUserId: "usr_1",
    provider: "codex",
    name: "default",
    kind: "auth-json",
    status: "active",
    encryptedPayload: "sealed:old",
    encryptionKeyId: "k-test",
    payloadSha256: "old-sha",
    metadata: { lastRefresh: "2026-07-01T00:00:00.000Z", authMode: "chatgpt" },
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

const codexBlueprint: NewWorkspace = Schema.decodeUnknownSync(newWorkspaceSchema)({
  sources: { workspace: { url: "https://github.com/example/repo.git" } },
  harness: { id: "opencode" },
  runtime: { credentialRefs: [{ provider: "codex", ref: "connected-account:cacc_codex" }] },
});

const noCodexBlueprint: NewWorkspace = Schema.decodeUnknownSync(newWorkspaceSchema)({
  sources: { workspace: { url: "https://github.com/example/repo.git" } },
  harness: { id: "opencode" },
});

const authJsonWithRefresh = (lastRefresh: string): string =>
  JSON.stringify({ tokens: { refresh_token: "rt-rotated" }, last_refresh: lastRefresh });

describe("isNewerCodexAuthRefresh", () => {
  it("never persists when the observed auth.json has no last_refresh", () => {
    expect(
      isNewerCodexAuthRefresh({ observedLastRefresh: undefined, storedLastRefresh: undefined }),
    ).toBe(false);
    expect(
      isNewerCodexAuthRefresh({
        observedLastRefresh: undefined,
        storedLastRefresh: "2026-07-01T00:00:00.000Z",
      }),
    ).toBe(false);
  });

  it("persists a first-ever refresh timestamp", () => {
    expect(
      isNewerCodexAuthRefresh({
        observedLastRefresh: "2026-07-01T00:00:00.000Z",
        storedLastRefresh: undefined,
      }),
    ).toBe(true);
  });

  it("persists only strictly newer refreshes (rotated-refresh-token safety)", () => {
    const stored = "2026-07-01T00:00:00.000Z";
    expect(
      isNewerCodexAuthRefresh({
        observedLastRefresh: "2026-07-02T00:00:00.000Z",
        storedLastRefresh: stored,
      }),
    ).toBe(true);
    // Equal must NOT write.
    expect(
      isNewerCodexAuthRefresh({ observedLastRefresh: stored, storedLastRefresh: stored }),
    ).toBe(false);
    // Older must NOT write.
    expect(
      isNewerCodexAuthRefresh({
        observedLastRefresh: "2026-06-30T00:00:00.000Z",
        storedLastRefresh: stored,
      }),
    ).toBe(false);
  });

  it("keeps the stored copy when the observed timestamp is unparseable", () => {
    expect(
      isNewerCodexAuthRefresh({
        observedLastRefresh: "not-a-date",
        storedLastRefresh: "2026-07-01T00:00:00.000Z",
      }),
    ).toBe(false);
  });

  it("prefers a valid observed timestamp over an unparseable stored one", () => {
    expect(
      isNewerCodexAuthRefresh({
        observedLastRefresh: "2026-07-01T00:00:00.000Z",
        storedLastRefresh: "garbage",
      }),
    ).toBe(true);
  });
});

describe("syncBackCodexAuthJson", () => {
  it.effect("persists a strictly newer auth.json with merged metadata and sync bookkeeping", () => {
    const accounts = connectedAccountRepoStub(createCodexAccount());
    const rotated = authJsonWithRefresh("2026-07-04T12:00:00.000Z");

    return Effect.gen(function* () {
      yield* syncBackCodexAuthJson({
        blueprint: codexBlueprint,
        credentialCipher: fakeCipher,
        readAuthJson: () => Effect.succeed(rotated),
      });

      const expectedPlaintext = JSON.stringify({ authJson: rotated });
      expect(accounts.replacePayload).toHaveBeenCalledWith({
        id: "cacc_codex",
        encryptedPayload: `sealed:${expectedPlaintext}`,
        encryptionKeyId: "k-test",
        payloadSha256: sha256Hex(expectedPlaintext),
        // A stored account always carries its revision, and the write is fenced on it.
        expectedRevision: 1,
        metadata: expect.objectContaining({
          lastRefresh: "2026-07-04T12:00:00.000Z",
          // Pre-existing metadata untouched by the parse survives the merge.
          authMode: "chatgpt",
        }),
      });
      expect(accounts.updateSyncState).toHaveBeenCalledWith(
        expect.objectContaining({ id: "cacc_codex", lastSyncedAt: expect.any(Date) }),
      );
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("never writes when the observed refresh is equal to the stored one", () => {
    const accounts = connectedAccountRepoStub(createCodexAccount());

    return Effect.gen(function* () {
      yield* syncBackCodexAuthJson({
        blueprint: codexBlueprint,
        credentialCipher: fakeCipher,
        readAuthJson: () => Effect.succeed(authJsonWithRefresh("2026-07-01T00:00:00.000Z")),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
      expect(accounts.updateSyncState).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("never writes when the observed refresh is older than the stored one", () => {
    const accounts = connectedAccountRepoStub(createCodexAccount());

    return Effect.gen(function* () {
      yield* syncBackCodexAuthJson({
        blueprint: codexBlueprint,
        credentialCipher: fakeCipher,
        readAuthJson: () => Effect.succeed(authJsonWithRefresh("2026-06-01T00:00:00.000Z")),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("skips (with a warning, not a failure) when auth.json cannot be read", () => {
    const accounts = connectedAccountRepoStub(createCodexAccount());

    return Effect.gen(function* () {
      yield* syncBackCodexAuthJson({
        blueprint: codexBlueprint,
        credentialCipher: fakeCipher,
        readAuthJson: () => Effect.fail(new Error("container is gone")),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("skips when the observed auth.json is invalid", () => {
    const accounts = connectedAccountRepoStub(createCodexAccount());

    return Effect.gen(function* () {
      yield* syncBackCodexAuthJson({
        blueprint: codexBlueprint,
        credentialCipher: fakeCipher,
        readAuthJson: () => Effect.succeed("{ this is not json"),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("no-ops without touching the repo when the blueprint has no codex ref", () => {
    const accounts = connectedAccountRepoStub(createCodexAccount());
    const readAuthJson = vi.fn(() =>
      Effect.succeed(authJsonWithRefresh("2026-07-04T00:00:00.000Z")),
    );

    return Effect.gen(function* () {
      yield* syncBackCodexAuthJson({
        blueprint: noCodexBlueprint,
        credentialCipher: fakeCipher,
        readAuthJson,
      });

      expect(readAuthJson).not.toHaveBeenCalled();
      expect(accounts.getById).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("skips when the connected account has been archived since launch", () => {
    const accounts = connectedAccountRepoStub(createCodexAccount({ archivedAt: new Date() }));

    return Effect.gen(function* () {
      yield* syncBackCodexAuthJson({
        blueprint: codexBlueprint,
        credentialCipher: fakeCipher,
        readAuthJson: () => Effect.succeed(authJsonWithRefresh("2026-07-04T00:00:00.000Z")),
      });

      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("degrades to a warning when the repo write fails", () => {
    const accounts = {
      getById: vi.fn((_id: string) =>
        Effect.succeed({ ...createCodexAccount(), isDefault: false }),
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
      yield* syncBackCodexAuthJson({
        blueprint: codexBlueprint,
        credentialCipher: fakeCipher,
        readAuthJson: () => Effect.succeed(authJsonWithRefresh("2026-07-04T00:00:00.000Z")),
      });

      expect(accounts.updateSyncState).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });
});

describe("persistCodexAuthJsonIfNewer", () => {
  it.effect("persists a strictly newer auth.json and reports 'synced'", () => {
    const accounts = connectedAccountRepoStub(createCodexAccount());
    const rotated = authJsonWithRefresh("2026-07-04T12:00:00.000Z");

    return Effect.gen(function* () {
      const outcome = yield* persistCodexAuthJsonIfNewer({
        connectedAccountId: "cacc_codex",
        observedAuthJson: rotated,
        credentialCipher: fakeCipher,
        source: "test",
        sourceRevision: "unknown",
      });

      expect(outcome).toBe("synced");
      expect(accounts.replacePayload).toHaveBeenCalledOnce();
      expect(accounts.updateSyncState).toHaveBeenCalledOnce();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("reports 'skipped-not-newer' for an equal refresh without writing", () => {
    const accounts = connectedAccountRepoStub(createCodexAccount());

    return Effect.gen(function* () {
      const outcome = yield* persistCodexAuthJsonIfNewer({
        connectedAccountId: "cacc_codex",
        observedAuthJson: authJsonWithRefresh("2026-07-01T00:00:00.000Z"),
        credentialCipher: fakeCipher,
        source: "test",
        sourceRevision: "unknown",
      });

      expect(outcome).toBe("skipped-not-newer");
      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("reports 'skipped-copy' for a copy's placeholder refresh token, however new", () => {
    const accounts = connectedAccountRepoStub(createCodexAccount());

    return Effect.gen(function* () {
      const outcome = yield* persistCodexAuthJsonIfNewer({
        connectedAccountId: "cacc_codex",
        observedAuthJson: JSON.stringify({
          tokens: { refresh_token: CODEX_COPY_REFRESH_TOKEN },
          last_refresh: "2099-01-01T00:00:00.000Z",
        }),
        credentialCipher: fakeCipher,
        source: "test",
        sourceRevision: "unknown",
      });

      expect(outcome).toBe("skipped-copy");
      expect(accounts.replacePayload).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("reports 'skipped-invalid-file' for unparseable contents", () => {
    const accounts = connectedAccountRepoStub(createCodexAccount());

    return Effect.gen(function* () {
      const outcome = yield* persistCodexAuthJsonIfNewer({
        connectedAccountId: "cacc_codex",
        observedAuthJson: "{ not json",
        credentialCipher: fakeCipher,
        source: "test",
        sourceRevision: "unknown",
      });

      expect(outcome).toBe("skipped-invalid-file");
      expect(accounts.getById).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("reports 'skipped-account-unavailable' for a missing or archived account", () => {
    const accounts = connectedAccountRepoStub(undefined);

    return Effect.gen(function* () {
      const outcome = yield* persistCodexAuthJsonIfNewer({
        connectedAccountId: "cacc_codex",
        observedAuthJson: authJsonWithRefresh("2026-07-04T00:00:00.000Z"),
        credentialCipher: fakeCipher,
        source: "test",
        sourceRevision: "unknown",
      });

      expect(outcome).toBe("skipped-account-unavailable");
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });

  it.effect("reports 'failed' (never throwing) when the repo write crashes", () => {
    const accounts = {
      getById: vi.fn((_id: string) =>
        Effect.succeed({ ...createCodexAccount(), isDefault: false }),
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
      const outcome = yield* persistCodexAuthJsonIfNewer({
        connectedAccountId: "cacc_codex",
        observedAuthJson: authJsonWithRefresh("2026-07-04T00:00:00.000Z"),
        credentialCipher: fakeCipher,
        source: "test",
        sourceRevision: "unknown",
      });

      expect(outcome).toBe("failed");
      expect(accounts.updateSyncState).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideAccounts(accounts)));
  });
});
