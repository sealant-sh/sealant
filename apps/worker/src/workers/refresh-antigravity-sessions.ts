/**
 * Keep-fresh sweeper for Antigravity personal Google OAuth logins (kind "antigravity-token") —
 * docs/connected-accounts-design.md §6a "One refresher".
 *
 * Google OAuth access tokens expire after 60 minutes, and `agy acp` rejects `session/new` once a
 * token without `refresh_token` is within 5 minutes of expiry. The store holds the only
 * `refresh_token`; workspaces receive a stripped access-token-only copy. This sweeper scans every
 * 10 minutes with a 20-minute horizon, materializes the stored token with a past `token.expiry`
 * into a private 0700 HOME, runs `agy models` (zero LLM tokens), persists the refreshed token
 * newest-wins, and pushes the new stripped copy to every running workspace and home holding it.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";

import {
  antigravityTokenCanRefresh,
  antigravityTokenCopy,
  parseAntigravityTokenJson,
  parseAntigravityTokenPayload,
  provisionAntigravityHome,
  readAntigravityHomeToken,
  readStoredAntigravityExpiresAt,
  removeAntigravityHome,
  type CredentialCipherService,
} from "@sealant/credentials";
import { ConnectedAccountRepo, type ConnectedAccount, ConnectedAccountSyncRepo } from "@sealant/db";
import {
  childProcessEnv,
  persistAntigravityTokenIfNewer,
  type SealantTargetDerivationOptions,
} from "@sealant/workspaces";
import { Cause, Clock, Effect, Predicate } from "effect";

import {
  pushRefreshedCopy,
  refreshUnderClaim,
  type KeepFreshOutcome,
  type KeepFreshPush,
} from "./keep-fresh.js";
import { fromPromise, SweepPassError } from "./sweep.js";

/** How often the sweeper scans. Google access tokens live 60 minutes. */
export const ANTIGRAVITY_SESSION_REFRESH_INTERVAL_MS = 10 * 60 * 1_000;

/**
 * Refresh any token expiring within 20 minutes (or already expired): two sweep windows ahead of
 * `agy`'s 5-minute client refresh buffer.
 */
export const ANTIGRAVITY_SESSION_REFRESH_HORIZON_MS = 20 * 60 * 1_000;

/** How long one account's refresh (CLI, persist, push) may hold its claim. */
const REFRESH_CLAIM_MS = 5 * 60 * 1_000;

/** Hard cap on one `agy models` refresh; a hung CLI must not wedge the sweep. */
const REFRESH_TIMEOUT_MS = 60 * 1_000;

const AUTH_REFUSED_PATTERN = /please sign in|invalid_grant|authentication required/i;

/** Selection rule, exported for tests. */
export const needsAntigravitySessionRefresh = (
  storedExpiresAt: number | undefined,
  now: number = Date.now(),
): boolean => {
  return (
    storedExpiresAt !== undefined && storedExpiresAt <= now + ANTIGRAVITY_SESSION_REFRESH_HORIZON_MS
  );
};

/**
 * The private copy `agy models` runs on: the stored file WITH its `refresh_token`, with
 * `token.expiry` marked 2 minutes in the past so the CLI refreshes immediately rather than waiting
 * for its internal 5-minute threshold.
 */
export const antigravityDueForRefresh = (tokenJson: string, now: number): string => {
  const parsed: unknown = JSON.parse(tokenJson);
  const document = Predicate.isObject(parsed) ? parsed : {};
  const token = Predicate.isObject(document["token"]) ? document["token"] : {};
  return JSON.stringify({
    ...document,
    token: { ...token, expiry: new Date(now - 2 * 60_000).toISOString() },
  });
};

const buildEnv = (home: string): Record<string, string | undefined> =>
  childProcessEnv({
    remove: ["GOOGLE_API_KEY", "GEMINI_API_KEY", "ANTIGRAVITY_API_KEY"],
    set: {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
    },
  });

export interface AntigravityRefreshCommandResult {
  readonly exitCode: number | null;
  readonly refusedForGood: boolean;
}

export type RunAntigravityRefresh = (home: string) => Promise<AntigravityRefreshCommandResult>;

/** The live refresh: `agy models` (or the CLI at `cliPath`) against the provisioned home. */
const antigravityRefreshRunner =
  (cliPath: string | undefined): RunAntigravityRefresh =>
  (home) =>
    new Promise((resolve, reject) => {
      const executable = cliPath ?? "agy";
      const child = spawn(executable, ["models"], {
        env: buildEnv(home),
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString("utf8");
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Antigravity refresh (`agy models`) timed out."));
      }, REFRESH_TIMEOUT_MS);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        resolve({
          exitCode,
          refusedForGood: exitCode !== 0 && AUTH_REFUSED_PATTERN.test(stderr),
        });
      });
    });

export type AntigravitySessionRefreshOutcome = KeepFreshOutcome;

/** Whether the stored token is due: one with no `refresh_token` has nothing to refresh. */
const lookAtAntigravityLogin = (
  account: ConnectedAccount,
  credentialCipher: CredentialCipherService,
  now: number,
  describe: string,
) =>
  Effect.gen(function* () {
    const plaintext = yield* credentialCipher.decrypt(account.encryptedPayload);
    const payload = parseAntigravityTokenPayload(JSON.parse(plaintext));
    if (!antigravityTokenCanRefresh(payload.tokenJson)) {
      yield* Effect.logInfo(`${describe} skipped: the stored login has no refresh_token.`);
      return { kind: "skipped" } as const;
    }
    const parsed = parseAntigravityTokenJson(payload.tokenJson);
    const storedExpiresAt =
      (parsed.valid ? parsed.metadata.expiresAt : undefined) ??
      readStoredAntigravityExpiresAt(account.metadata);
    return needsAntigravitySessionRefresh(storedExpiresAt, now)
      ? ({ kind: "due", login: payload.tokenJson } as const)
      : ({ kind: "fresh", copyJson: () => antigravityTokenCopy(payload.tokenJson) } as const);
  });

const refreshOneAccount = Effect.fn("sealant.credential.refresh_login", {
  attributes: { "sealant.credential.provider": "antigravity" },
})(function* (input: {
  readonly account: ConnectedAccount;
  readonly credentialCipher: CredentialCipherService;
  readonly targetOptions: SealantTargetDerivationOptions;
  readonly now: number;
  readonly runRefresh?: RunAntigravityRefresh;
  /** The Antigravity CLI (`ANTIGRAVITY_CLI_PATH`); `agy` on the PATH when unset. */
  readonly cliPath?: string;
  /** For tests; defaults to the live control channel. */
  readonly controlChannel?: KeepFreshPush["controlChannel"];
}) {
  const { account, credentialCipher, now } = input;
  const describe = `Antigravity OAuth token (keep-fresh sweeper): account ${account.id}`;
  const push: KeepFreshPush = {
    provider: "antigravity",
    credentialCipher,
    targetOptions: input.targetOptions,
    ...(input.controlChannel === undefined ? {} : { controlChannel: input.controlChannel }),
  };

  return yield* refreshUnderClaim({
    account,
    now,
    claimMs: REFRESH_CLAIM_MS,
    describe,
    push,
    look: (row) => lookAtAntigravityLogin(row, credentialCipher, now, describe),
    refresh: (claimed, tokenJson) =>
      Effect.acquireUseRelease(
        // A home that cannot be made (no writable tmp dir) is a failed refresh, not a crash.
        Effect.try({
          try: () =>
            provisionAntigravityHome({ tokenJson: antigravityDueForRefresh(tokenJson, now) }),
          catch: (cause) => new SweepPassError({ sweep: "antigravity_provision", cause }),
        }),
        (provisioned) =>
          Effect.gen(function* () {
            const runRefresh = input.runRefresh ?? antigravityRefreshRunner(input.cliPath);
            const result = yield* fromPromise("antigravity_refresh", () =>
              runRefresh(provisioned.home),
            ).pipe(
              Effect.catch((cause) =>
                Effect.logWarning(`${describe}: the refresh did not complete.`, cause).pipe(
                  Effect.as(undefined),
                ),
              ),
            );

            const observed = readAntigravityHomeToken(provisioned.home);
            if (observed === undefined) {
              yield* Effect.logWarning(
                `${describe} failed-read: no readable antigravity-oauth-token after the refresh.`,
              );
              return "failed" as const;
            }

            const persisted = yield* persistAntigravityTokenIfNewer({
              connectedAccountId: claimed.id,
              observedTokenJson: observed,
              credentialCipher,
              source: "keep-fresh sweeper",
              sourceRevision: claimed.credentialRevision,
            });

            if (persisted === "synced") {
              yield* pushRefreshedCopy({
                account: claimed,
                copyJson: antigravityTokenCopy(observed),
                push,
                describe,
              });
              return "refreshed" as const;
            }
            if (persisted === "skipped-superseded") return "skipped" as const;

            if (result?.refusedForGood === true) {
              const accounts = yield* ConnectedAccountSyncRepo;
              yield* accounts.markInvalid({ id: claimed.id, revision: claimed.credentialRevision });
              yield* Effect.logWarning(
                `${describe} refused: Google refused the refresh token — reconnect needed.`,
              );
              return "refused" as const;
            }
            return "failed" as const;
          }),
        (provisioned) => Effect.sync(() => removeAntigravityHome(provisioned.home)),
      ),
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`${describe} failed: refresh crashed.`, Cause.fail(error)).pipe(
        Effect.as("failed" as const),
      ),
    ),
  );
});

export interface RefreshAntigravitySessionCredentialsOptions {
  readonly credentialCipher: CredentialCipherService;
  /** How the push reaches running workspaces (the worker's own target derivation). */
  readonly targetOptions?: SealantTargetDerivationOptions;
  /** The Antigravity CLI (`ANTIGRAVITY_CLI_PATH`); `agy` on the PATH when unset. */
  readonly antigravityCliPath?: string;
}

/**
 * One sweeper tick: scan active Antigravity accounts and refresh every one due. Returns the number
 * refreshed. Never rejects on per-account trouble; only infrastructure failures reject.
 */
export const refreshAntigravitySessionCredentials = Effect.fn(
  "sealant.credential.antigravity_refresh_sweep",
)(function* (options: RefreshAntigravitySessionCredentialsOptions) {
  const accounts = yield* ConnectedAccountRepo;
  const syncs = yield* ConnectedAccountSyncRepo;
  const candidates = yield* accounts.listActiveByProviderKind({
    provider: "antigravity",
    kind: "antigravity-token",
  });
  let refreshed = 0;
  for (const account of candidates) {
    // Read when the account's turn comes: the claim and the staleness check measure from now.
    const now = yield* Clock.currentTimeMillis;
    const outcome = yield* refreshOneAccount({
      account,
      credentialCipher: options.credentialCipher,
      targetOptions: options.targetOptions ?? {},
      now,
      ...(options.antigravityCliPath === undefined ? {} : { cliPath: options.antigravityCliPath }),
    });
    if (outcome === "refreshed") refreshed += 1;
    if (outcome !== "skipped" && outcome !== "fresh") {
      yield* syncs
        .updateSyncState({
          id: account.id,
          metadataPatch: { lastRefreshOutcome: outcome },
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `keep-fresh sweeper: could not record the Antigravity refresh outcome for ${account.id}.`,
              Cause.fail(error),
            ),
          ),
        );
    }
  }
  return refreshed;
});

export { refreshOneAccount as refreshAntigravitySessionAccount };
