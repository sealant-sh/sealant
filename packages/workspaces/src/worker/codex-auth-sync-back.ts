import {
  codexAuthJsonCanRefresh,
  codexAuthJsonLogin,
  loginClassOf,
  parseCodexAuthJson,
  parseCodexCredentialPayload,
  sha256Hex,
  type CredentialCipherService,
} from "@sealant/credentials";
import { ConnectedAccountRepo, ConnectedAccountSyncRepo } from "@sealant/db";
import { Cause, Effect } from "effect";

import { readStoredCodexLastRefresh } from "./connected-account-resolver.js";

/*
Persisting a refreshed Codex auth.json (design doc §2 codex / §6a). The official Codex CLI ROTATES
the refresh token when it refreshes, so the store's login is replaced ONLY when the observed
`last_refresh` is strictly newer than the stored copy's: writing an equal-or-older file back could
clobber a fresher rotation and permanently brick the credential. Workspaces hold copies that cannot
refresh, so the only observer is the store's own refresher (the keep-fresh sweeper), which passes
the revision it refreshed from.
*/

/**
 * Newest-wins guard: persist the observed auth.json only when its `last_refresh` is strictly
 * newer than the stored one (or the stored copy has none). Unparseable or missing observed
 * timestamps never win — when in doubt, keep the stored copy.
 */
export const isNewerCodexAuthRefresh = (input: {
  readonly observedLastRefresh: string | undefined;
  readonly storedLastRefresh: string | undefined;
}): boolean => {
  if (input.observedLastRefresh === undefined) {
    return false;
  }

  const observed = Date.parse(input.observedLastRefresh);

  if (Number.isNaN(observed)) {
    return false;
  }

  if (input.storedLastRefresh === undefined) {
    return true;
  }

  const stored = Date.parse(input.storedLastRefresh);

  if (Number.isNaN(stored)) {
    // Stored value is unreadable; a valid observed timestamp is strictly better information.
    return true;
  }

  return observed > stored;
};

const storesApiKey = (plaintext: string): boolean => {
  try {
    return loginClassOf("codex", parseCodexCredentialPayload(JSON.parse(plaintext))) === "api-key";
  } catch {
    return false;
  }
};

/** One-line outcome of a persist attempt; the reason string lands verbatim in the log line. */
export type CodexAuthPersistOutcome =
  | "synced"
  | "skipped-invalid-file"
  | "skipped-copy"
  | "skipped-account-unavailable"
  | "skipped-api-key"
  | "skipped-not-newer"
  | "skipped-superseded"
  | "failed";

export interface PersistCodexAuthJsonIfNewerInput {
  readonly connectedAccountId: string;
  /** The observed (possibly CLI-rotated) auth.json contents. */
  readonly observedAuthJson: string;
  readonly credentialCipher: CredentialCipherService;
  /** Names the observation path in the outcome log line (e.g. "keep-fresh sweeper"). */
  readonly source: string;
  /** The credential revision the observed file was written from. */
  readonly sourceRevision: number;
}

/**
 * The shared persist core: decide whether an observed auth.json may replace the stored copy
 * (parse → newest-wins on `last_refresh`) and write it if so. Used by the keep-fresh sweeper. Never
 * fails; every call logs exactly one outcome line and returns the outcome.
 */
export const persistCodexAuthJsonIfNewer = Effect.fn("sealant.credential.save_refreshed_login", {
  attributes: { "sealant.credential.provider": "codex" },
})(function* (input: PersistCodexAuthJsonIfNewerInput) {
  const describe = `Codex auth.json (${input.source}): account ${input.connectedAccountId}`;

  const outcome: CodexAuthPersistOutcome = yield* Effect.gen(function* () {
    const parsed = parseCodexAuthJson(input.observedAuthJson);

    if (!parsed.valid) {
      yield* Effect.logWarning(
        `${describe} skipped-invalid-file: observed auth.json is invalid (${parsed.reason}).`,
      );
      return "skipped-invalid-file" as const;
    }

    // A copy (placeholder refresh token) never replaces the store's login (§6a "One refresher").
    if (!codexAuthJsonCanRefresh(input.observedAuthJson)) {
      yield* Effect.logWarning(
        `${describe} skipped-copy: the observed auth.json holds the copy placeholder, not a refresh token.`,
      );
      return "skipped-copy" as const;
    }

    if (codexAuthJsonLogin(input.observedAuthJson)?.login === "api-key") {
      yield* Effect.logInfo(
        `${describe} skipped-api-key: the observed auth.json spends an API key, which is connected, never read back.`,
      );
      return "skipped-api-key" as const;
    }

    const accounts = yield* ConnectedAccountRepo;
    const syncs = yield* ConnectedAccountSyncRepo;

    // Re-read the CURRENT stored copy right before deciding — another observer may have synced a
    // fresher rotation since this one was captured.
    const account = yield* accounts.getById(input.connectedAccountId);

    if (account === undefined || account.archivedAt !== null) {
      yield* Effect.logWarning(
        `${describe} skipped-account-unavailable: the connected account is no longer available.`,
      );
      return "skipped-account-unavailable" as const;
    }

    if (account.credentialRevision !== input.sourceRevision) {
      yield* Effect.logInfo(
        `${describe} skipped-superseded: the observed file came from credential revision ${input.sourceRevision}; the account now holds revision ${account.credentialRevision}.`,
      );
      return "skipped-superseded" as const;
    }

    const storedPlaintext = yield* input.credentialCipher.decrypt(account.encryptedPayload);
    if (storesApiKey(storedPlaintext)) {
      yield* Effect.logInfo(
        `${describe} skipped-api-key: the account holds an API key, which an observed login never replaces.`,
      );
      return "skipped-api-key" as const;
    }

    const storedLastRefresh = readStoredCodexLastRefresh(account.metadata);
    const observedLastRefresh = parsed.metadata.lastRefresh;

    // NEVER write when equal or older (rotated-refresh-token safety, design doc §2 codex).
    if (!isNewerCodexAuthRefresh({ observedLastRefresh, storedLastRefresh })) {
      yield* Effect.logInfo(
        `${describe} skipped-not-newer: observed last_refresh ${observedLastRefresh ?? "none"} is not strictly newer than stored ${storedLastRefresh ?? "none"}.`,
      );
      return "skipped-not-newer" as const;
    }

    const plaintextPayload = JSON.stringify({ authJson: input.observedAuthJson });
    const sealed = yield* input.credentialCipher.encrypt(plaintextPayload);

    const replaced = yield* syncs.replacePayload({
      id: account.id,
      expectedRevision: account.credentialRevision,
      encryptedPayload: sealed.sealed,
      encryptionKeyId: sealed.keyId,
      payloadSha256: sha256Hex(plaintextPayload),
      metadata: {
        ...account.metadata,
        ...(parsed.metadata.accountId === undefined
          ? {}
          : { accountId: parsed.metadata.accountId }),
        ...(parsed.metadata.authMode === undefined ? {} : { authMode: parsed.metadata.authMode }),
        ...(parsed.metadata.lastRefresh === undefined
          ? {}
          : { lastRefresh: parsed.metadata.lastRefresh }),
        ...(parsed.metadata.email === undefined ? {} : { email: parsed.metadata.email }),
      },
    });

    if (replaced === undefined) {
      yield* Effect.logInfo(
        `${describe} skipped-superseded: the stored credential changed while this one was being decided on.`,
      );
      return "skipped-superseded" as const;
    }

    yield* syncs.updateSyncState({ id: account.id, lastSyncedAt: new Date() });

    yield* Effect.logInfo(
      `${describe} synced: persisted rotated auth.json (last_refresh ${observedLastRefresh ?? "none"}, previously ${storedLastRefresh ?? "none"}).`,
    );
    return "synced" as const;
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(
        `${describe} failed: persisting the auth.json crashed.`,
        Cause.fail(error),
      ).pipe(Effect.as("failed" as const)),
    ),
  );

  return outcome;
});
