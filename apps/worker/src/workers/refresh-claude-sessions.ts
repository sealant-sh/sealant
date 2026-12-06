/**
 * Keep-fresh sweeper for claude SESSION credentials (kind "credentials-json").
 *
 * Session access tokens live hours. Refresh used to be coupled solely to workspace activity, so an
 * account that sat idle went stale and every point-of-use consumer met an expired token first. This
 * sweeper periodically refreshes any active session account whose stored `claudeAiOauth.expiresAt`
 * is past or near — by the ONLY compliant means (docs/connected-accounts-design.md §2): the
 * decrypted file is materialized into a private per-invocation `CLAUDE_CONFIG_DIR` (0700/0600) and
 * the OFFICIAL Claude Code CLI (via the Agent SDK) is run against it with a minimal one-turn
 * prompt. The CLI rotates the session itself; the worker never calls Anthropic's token endpoint.
 * The rotated file is read back and persisted through the same newest-wins guards as the workspace
 * sync-back. The ping deliberately spends a trivial slice of the user's subscription — explicitly
 * approved trade-off for tokens that stay fresh.
 */
import { tmpdir } from "node:os";

import { query } from "@anthropic-ai/claude-agent-sdk";
import { providerLoginEnvNames } from "@sealant/api-contracts";
import {
  claudeCredentialsCanRefresh,
  claudeCredentialsCopy,
  parseClaudeCredentialPayload,
  parseClaudeCredentialsJson,
  provisionClaudeConfigDir,
  readClaudeConfigDirCredentials,
  readStoredClaudeExpiresAt,
  removeClaudeConfigDir,
  resolveClaudeCodeExecutable,
  type CredentialCipherService,
} from "@sealant/credentials";
import { ConnectedAccountRepo, type ConnectedAccount, ConnectedAccountSyncRepo } from "@sealant/db";
import {
  childProcessEnv,
  persistClaudeCredentialsIfNewer,
  type SealantTargetDerivationOptions,
} from "@sealant/workspaces";
import { Cause, Clock, Effect, Predicate } from "effect";

import { pushRefreshedCopy, refreshUnderClaim, type KeepFreshOutcome } from "./keep-fresh.js";
import { fromPromise, SweepPassError } from "./sweep.js";

/** How often the sweeper scans for stale session credentials. */
export const CLAUDE_SESSION_REFRESH_INTERVAL_MS = 15 * 60 * 1_000;

/**
 * Refresh anything expiring within this horizon (or already expired). An hour ahead of an access
 * token that lives about eight: four sweeps' worth of retries before a running session's copy
 * expires (docs/connected-accounts-design.md §6a).
 */
export const CLAUDE_SESSION_REFRESH_HORIZON_MS = 60 * 60 * 1_000;

/** How long one account's refresh (ping, persist, push) may hold its claim. */
const REFRESH_CLAIM_MS = 10 * 60 * 1_000;

/** Hard cap on one refresh ping; a hung CLI must not wedge the sweep. */
const REFRESH_PING_TIMEOUT_MS = 3 * 60 * 1_000;

/** Cheapest possible exchange: one turn, no tools, a single-token answer. */
const REFRESH_PING_PROMPT = "Reply with exactly: ok";

/**
 * Selection rule, exported for tests: refresh when a stored expiry exists and is past or within
 * the horizon. No stored expiry means staleness cannot be judged — leave the account alone (the
 * point-of-use paths still refresh it when it is actually consumed).
 */
export const needsClaudeSessionRefresh = (
  storedExpiresAt: number | undefined,
  now: number = Date.now(),
): boolean => {
  return (
    storedExpiresAt !== undefined && storedExpiresAt <= now + CLAUDE_SESSION_REFRESH_HORIZON_MS
  );
};

/**
 * Subprocess env for the refresh ping — same stripping as the inference engine: no ambient
 * Anthropic identity may bill the exchange, and no ambient CLAUDE_CODE_OAUTH_TOKEN may shadow the
 * provisioned config dir (which would disable the CLI's file-based refresh).
 */
const buildPingEnv = (configDir: string): Record<string, string | undefined> =>
  childProcessEnv({
    remove: [...providerLoginEnvNames.claude, "ANTHROPIC_PROFILE"],
    set: { CLAUDE_CONFIG_DIR: configDir, CLAUDE_AGENT_SDK_CLIENT_APP: "sealant-worker" },
  });

/**
 * One minimal official-CLI exchange against the provisioned config dir. The RESULT text is
 * irrelevant — the exchange exists so the CLI authenticates from the session file and rotates it.
 * Failures propagate to the caller, which still reads the file back (the CLI may have refreshed
 * before failing).
 */
const runRefreshPing = async (configDir: string): Promise<void> => {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("Claude session refresh ping timed out."));
  }, REFRESH_PING_TIMEOUT_MS);
  try {
    const exchange = query({
      prompt: REFRESH_PING_PROMPT,
      options: {
        pathToClaudeCodeExecutable: resolveClaudeCodeExecutable(import.meta.url),
        env: buildPingEnv(configDir),
        cwd: tmpdir(),
        tools: [],
        settingSources: [],
        includePartialMessages: false,
        maxTurns: 1,
        abortController: controller,
      },
    });
    // Drain to completion; only the CLI-side session rotation matters, not the reply.
    for await (const message of exchange) {
      void message;
    }
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The private copy the ping runs on: the stored file WITH its refresh token (this is the one place
 * it goes), its `expiresAt` marked as passed so the official CLI refreshes on this exchange rather
 * than at a moment of its own choosing. Tested 2026-10-01 (Claude Code 2.1.286): an expired
 * `expiresAt` with a refresh token present makes the CLI refresh before the request.
 */
const dueForRefresh = (credentialsJson: string, now: number): string => {
  const parsed: unknown = JSON.parse(credentialsJson);
  const document = Predicate.isObject(parsed) ? parsed : {};
  const grant = Predicate.isObject(document["claudeAiOauth"]) ? document["claudeAiOauth"] : {};
  return JSON.stringify({ ...document, claudeAiOauth: { ...grant, expiresAt: now - 60_000 } });
};

export type ClaudeSessionRefreshOutcome = KeepFreshOutcome;

/**
 * Whether the stored session file is due: an API key or a setup token has nothing to refresh, and
 * a file whose expiry is past or near is due. Never the db `kind` column: a reconnect may have
 * switched shapes.
 */
const lookAtClaudeLogin = (
  account: ConnectedAccount,
  credentialCipher: CredentialCipherService,
  now: number,
  describe: string,
) =>
  Effect.gen(function* () {
    const plaintext = yield* credentialCipher.decrypt(account.encryptedPayload);
    const payload = parseClaudeCredentialPayload(JSON.parse(plaintext));
    if ("apiKey" in payload) {
      yield* Effect.logInfo(`${describe} skipped: the account holds an API key.`);
      return { kind: "skipped" } as const;
    }
    if ("token" in payload) {
      yield* Effect.logInfo(
        `${describe} skipped-not-session-file: stored payload is a setup token despite kind credentials-json.`,
      );
      return { kind: "skipped" } as const;
    }
    const storedParsed = parseClaudeCredentialsJson(payload.credentialsJson);
    const storedExpiresAt =
      (storedParsed.valid ? storedParsed.metadata.expiresAt : undefined) ??
      readStoredClaudeExpiresAt(account.metadata);
    return needsClaudeSessionRefresh(storedExpiresAt, now)
      ? ({ kind: "due", login: payload.credentialsJson } as const)
      : ({
          kind: "fresh",
          copyJson: () => claudeCredentialsCopy(payload.credentialsJson),
        } as const);
  });

/**
 * Refresh one account if (and only if) its stored session file is stale, from the file as it
 * stands once claimed. Never fails; the shared persist core logs the per-account outcome line, and
 * abnormal conditions warn here.
 */
const refreshOneAccount = Effect.fn("sealant.credential.refresh_login", {
  attributes: { "sealant.credential.provider": "claude" },
})(function* (input: {
  readonly account: ConnectedAccount;
  readonly credentialCipher: CredentialCipherService;
  readonly targetOptions: SealantTargetDerivationOptions;
  readonly now: number;
}) {
  const { account, credentialCipher, now } = input;
  const describe = `Claude credentials (keep-fresh sweeper): account ${account.id}`;
  const push = {
    provider: "claude",
    credentialCipher,
    targetOptions: input.targetOptions,
  } as const;

  return yield* refreshUnderClaim({
    account,
    now,
    claimMs: REFRESH_CLAIM_MS,
    describe,
    push,
    look: (row) => lookAtClaudeLogin(row, credentialCipher, now, describe),
    // Materialize (refresh token included, due now) -> official-CLI ping -> read back -> persist
    // newest-wins -> push the copy -> remove the dir.
    refresh: (claimed, credentialsJson) =>
      Effect.acquireUseRelease(
        // A config dir that cannot be made (no writable tmp dir) is a failed refresh, not a crash.
        Effect.try({
          try: () =>
            provisionClaudeConfigDir({ credentialsJson: dueForRefresh(credentialsJson, now) }),
          catch: (cause) => new SweepPassError({ sweep: "claude_provision", cause }),
        }),
        (provisioned) =>
          Effect.gen(function* () {
            const pingError = yield* fromPromise("claude_refresh_ping", () =>
              runRefreshPing(provisioned.configDir),
            ).pipe(
              Effect.as(undefined),
              Effect.catch((cause) => Effect.succeed(cause)),
            );

            if (pingError !== undefined) {
              // Still read the file back below: the CLI may have rotated the session before failing.
              yield* Effect.logWarning(
                `${describe}: refresh ping did not complete cleanly; checking for a rotation anyway.`,
                pingError,
              );
            }

            const observed = readClaudeConfigDirCredentials(provisioned.configDir);

            if (observed === undefined) {
              yield* Effect.logWarning(
                `${describe} failed-read: provisioned config dir has no readable .credentials.json after the ping.`,
              );
              return "failed" as const;
            }

            // A refused refresh clears the grant from the file (tested: "OAuth session expired and
            // could not be refreshed" leaves no access or refresh token). The login is over: say so.
            if (!claudeCredentialsCanRefresh(observed)) {
              const accounts = yield* ConnectedAccountSyncRepo;
              yield* accounts.markInvalid({ id: claimed.id, revision: claimed.credentialRevision });
              yield* Effect.logWarning(
                `${describe} refused: the provider refused the refresh and the CLI cleared the login — reconnect needed.`,
              );
              return "refused" as const;
            }

            const persisted = yield* persistClaudeCredentialsIfNewer({
              connectedAccountId: claimed.id,
              observedCredentialsJson: observed,
              credentialCipher,
              source: "keep-fresh sweeper",
              sourceRevision: claimed.credentialRevision,
            });
            if (persisted === "skipped-superseded") return "skipped" as const;
            if (persisted !== "synced") return "failed" as const;

            // The previous access token is revoked now: running workspaces get the new copy at once.
            yield* pushRefreshedCopy({
              account: claimed,
              copyJson: claudeCredentialsCopy(observed),
              push,
              describe,
            });
            return "refreshed" as const;
          }),
        (provisioned) => Effect.sync(() => removeClaudeConfigDir(provisioned.configDir)),
      ),
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`${describe} failed: refresh crashed.`, Cause.fail(error)).pipe(
        Effect.as("failed" as const),
      ),
    ),
  );
});

export interface RefreshClaudeSessionCredentialsOptions {
  readonly credentialCipher: CredentialCipherService;
  /** How the push reaches running workspaces (the worker's own target derivation). */
  readonly targetOptions?: SealantTargetDerivationOptions;
}

/**
 * One sweeper tick: scan active claude credentials-json accounts and refresh every stale one.
 * Returns the number of accounts refreshed. Never rejects on per-account trouble (warnings only);
 * only infrastructure failures (db unreachable) reject, which the caller logs.
 */
export const refreshClaudeSessionCredentials = Effect.fn("sealant.credential.claude_refresh_sweep")(
  function* (options: RefreshClaudeSessionCredentialsOptions) {
    const accounts = yield* ConnectedAccountRepo;
    const syncs = yield* ConnectedAccountSyncRepo;
    const candidates = yield* accounts.listActiveByProviderKind({
      provider: "claude",
      kind: "credentials-json",
    });
    let refreshed = 0;
    for (const account of candidates) {
      // Read when the account's turn comes: earlier accounts' refreshes can take minutes, and the
      // claim and the staleness check both measure from now.
      const now = yield* Clock.currentTimeMillis;
      const outcome = yield* refreshOneAccount({
        account,
        credentialCipher: options.credentialCipher,
        targetOptions: options.targetOptions ?? {},
        now,
      });
      if (outcome === "refreshed") {
        refreshed += 1;
      }
      // Record what this sweep did, so a surface can report freshness as an observation instead
      // of parsing a payload it must never see (Mend's ADR 0005). `skipped` is not recorded: it
      // means this sweep had nothing to say about the credential.
      if (outcome !== "skipped") {
        yield* syncs
          .updateSyncState({
            id: account.id,
            metadataPatch: { lastRefreshOutcome: outcome },
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `keep-fresh sweeper: could not record the refresh outcome for ${account.id}.`,
                Cause.fail(error),
              ),
            ),
          );
      }
    }
    return refreshed;
  },
);

export { refreshOneAccount as refreshClaudeSessionAccount };
