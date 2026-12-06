/**
 * Keep-fresh sweeper for Codex logins (connected accounts of kind "auth-json") —
 * docs/connected-accounts-design.md §6a "One refresher".
 *
 * The store holds the only refresh token of a Codex login; every workspace and inference call runs
 * on a copy whose refresh token is a placeholder, so nothing else can rotate it. This sweeper keeps
 * the stored login fresh by the ONLY compliant means: the decrypted auth.json is materialized into
 * a private per-invocation CODEX_HOME (0700/0600) and the OFFICIAL Codex CLI is asked to refresh it
 * (`codex app-server` → `getAuthStatus { refreshToken: true, includeToken: true }`, which runs the
 * CLI's own refresh-token flow — no model request). The worker never calls OpenAI's token endpoint.
 * The rotated file is read back, persisted newest-wins, and pushed to running workspaces.
 *
 * Tested 2026-10-01 (Codex 0.159.2; the flag exists in the pinned 0.148.0): the refresh runs in
 * about a second; a Codex refresh leaves the previous access token valid, so the push has no
 * deadline beyond its expiry.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";

import { providerLoginEnvNames } from "@sealant/api-contracts";
import {
  codexAuthJsonCanRefresh,
  codexAuthJsonCopy,
  parseCodexAuthJson,
  parseCodexCredentialPayload,
  provisionCodexHome,
  readCodexHomeAuthJson,
  removeCodexHome,
  type CredentialCipherService,
} from "@sealant/credentials";
import { ConnectedAccountRepo, type ConnectedAccount, ConnectedAccountSyncRepo } from "@sealant/db";
import {
  childProcessEnv,
  persistCodexAuthJsonIfNewer,
  type SealantTargetDerivationOptions,
} from "@sealant/workspaces";
import { Cause, Clock, Effect, Predicate } from "effect";

import { pushRefreshedCopy, refreshUnderClaim, type KeepFreshOutcome } from "./keep-fresh.js";
import { fromPromise, SweepPassError } from "./sweep.js";

/** How often the sweeper scans. A Codex access token lives about ten days. */
export const CODEX_SESSION_REFRESH_INTERVAL_MS = 60 * 60 * 1_000;

/** Refresh an access token that expires within this horizon (or already has). */
export const CODEX_SESSION_REFRESH_HORIZON_MS = 24 * 60 * 60 * 1_000;

/** With no readable access-token expiry, refresh a login older than this (Codex's own is 8 days). */
const CODEX_REFRESH_FALLBACK_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

/** Hard cap on one refresh; a hung CLI must not wedge the sweep. */
const REFRESH_TIMEOUT_MS = 2 * 60 * 1_000;

/** How long one account's refresh (CLI, persist, push) may hold its claim. */
const REFRESH_CLAIM_MS = 10 * 60 * 1_000;

/** The access token's `exp` claim, in ms; undefined when the file or the JWT cannot be read. */
export const codexAccessTokenExpiresAt = (authJson: string): number | undefined => {
  try {
    const document: unknown = JSON.parse(authJson);
    const tokens = Predicate.isObject(document) ? document["tokens"] : undefined;
    const token = Predicate.isObject(tokens) ? tokens["access_token"] : undefined;
    if (typeof token !== "string") return undefined;
    const segment = token.split(".")[1];
    if (segment === undefined) return undefined;
    const claims: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    const exp = Predicate.isObject(claims) ? claims["exp"] : undefined;
    return typeof exp === "number" ? exp * 1_000 : undefined;
  } catch {
    return undefined;
  }
};

/** Selection rule, exported for tests. */
export const needsCodexSessionRefresh = (input: {
  readonly accessExpiresAt: number | undefined;
  readonly lastRefresh: number | undefined;
  readonly now: number;
}): boolean => {
  if (input.accessExpiresAt !== undefined) {
    return input.accessExpiresAt <= input.now + CODEX_SESSION_REFRESH_HORIZON_MS;
  }
  return (
    input.lastRefresh !== undefined && input.lastRefresh < input.now - CODEX_REFRESH_FALLBACK_AGE_MS
  );
};

/** The official CLI's JS launcher (the same pinned package the API's inference engine runs). */
const codexCommand = (): readonly string[] => {
  const require = createRequire(import.meta.url);
  return [process.execPath, require.resolve("@openai/codex/bin/codex.js")];
};

/** Subprocess env: ambient OpenAI identities stripped, the provisioned home injected. */
const buildEnv = (codexHome: string): Record<string, string | undefined> =>
  childProcessEnv({
    remove: [...providerLoginEnvNames.codex, "OPENAI_BASE_URL"],
    set: { CODEX_HOME: codexHome },
  });

/**
 * Ask the official CLI to refresh the login in `codexHome`. Answers whether the CLI withheld the
 * token afterwards — what it does when the refresh was refused for good (the refresh token was
 * used, expired or revoked). Rejects on a crash or timeout: nothing was learned.
 */
const runCodexRefresh = (
  codexHome: string,
  signal: AbortSignal,
): Promise<{ readonly refusedForGood: boolean }> =>
  new Promise((resolve, reject) => {
    const [executable, ...leading] = codexCommand();
    if (executable === undefined) {
      reject(new Error("No Codex CLI to run."));
      return;
    }
    // Aborted (the sweep interrupted, the worker stopping): the CLI is killed, not left running.
    const child = spawn(executable, [...leading, "app-server"], {
      env: buildEnv(codexHome),
      stdio: ["pipe", "pipe", "ignore"],
      signal,
      killSignal: "SIGKILL",
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Codex refresh timed out."));
    }, REFRESH_TIMEOUT_MS);
    const finish = (outcome: { refusedForGood: boolean } | Error) => {
      clearTimeout(timer);
      child.kill();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    child.on("error", (error) => finish(error));
    child.on("exit", (code) => finish(new Error(`Codex app-server exited (${String(code)}).`)));
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!Predicate.isObject(message)) return;
      const error = Predicate.isObject(message["error"]) ? message["error"] : undefined;
      if (message["id"] === 1) {
        if (error !== undefined) {
          finish(new Error(`Codex initialize failed: ${String(error["message"])}`));
          return;
        }
        send({ method: "initialized" });
        send({
          id: 2,
          method: "getAuthStatus",
          params: { includeToken: true, refreshToken: true },
        });
        return;
      }
      if (message["id"] === 2) {
        if (error !== undefined) {
          finish(new Error(`Codex getAuthStatus failed: ${String(error["message"])}`));
          return;
        }
        // The token itself is never kept or logged: only whether it was withheld.
        const result = Predicate.isObject(message["result"]) ? message["result"] : undefined;
        const withheld =
          result !== undefined &&
          result["authMethod"] !== null &&
          result["authMethod"] !== undefined &&
          (result["authToken"] === null || result["authToken"] === undefined);
        finish({ refusedForGood: withheld });
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "sealant-worker", version: "0.0.0" } },
    });
  });

export type CodexSessionRefreshOutcome = KeepFreshOutcome;

/** Whether the stored login is due: an API key, or a login with no refresh token, is not. */
const lookAtCodexLogin = (
  account: ConnectedAccount,
  credentialCipher: CredentialCipherService,
  now: number,
  describe: string,
) =>
  Effect.gen(function* () {
    const plaintext = yield* credentialCipher.decrypt(account.encryptedPayload);
    const payload = parseCodexCredentialPayload(JSON.parse(plaintext));
    if ("apiKey" in payload) {
      yield* Effect.logInfo(`${describe} skipped: the account holds an API key.`);
      return { kind: "skipped" } as const;
    }
    const { authJson } = payload;

    // An API-key login has nothing to refresh; a stored copy would be a bug to report, not refresh.
    if (!codexAuthJsonCanRefresh(authJson)) {
      yield* Effect.logInfo(`${describe} skipped: the stored login has no refresh token.`);
      return { kind: "skipped" } as const;
    }

    const parsed = parseCodexAuthJson(authJson);
    const lastRefresh =
      parsed.valid && parsed.metadata.lastRefresh !== undefined
        ? Date.parse(parsed.metadata.lastRefresh)
        : undefined;
    return needsCodexSessionRefresh({
      accessExpiresAt: codexAccessTokenExpiresAt(authJson),
      lastRefresh: Number.isNaN(lastRefresh ?? 0) ? undefined : lastRefresh,
      now,
    })
      ? ({ kind: "due", login: authJson } as const)
      : ({ kind: "fresh", copyJson: () => codexAuthJsonCopy(authJson) } as const);
  });

const refreshOneAccount = Effect.fn("sealant.credential.refresh_login", {
  attributes: { "sealant.credential.provider": "codex" },
})(function* (input: {
  readonly account: ConnectedAccount;
  readonly credentialCipher: CredentialCipherService;
  readonly targetOptions: SealantTargetDerivationOptions;
  readonly now: number;
}) {
  const { account, credentialCipher, now } = input;
  const describe = `Codex auth.json (keep-fresh sweeper): account ${account.id}`;
  const push = { provider: "codex", credentialCipher, targetOptions: input.targetOptions } as const;

  return yield* refreshUnderClaim({
    account,
    now,
    claimMs: REFRESH_CLAIM_MS,
    describe,
    push,
    look: (row) => lookAtCodexLogin(row, credentialCipher, now, describe),
    refresh: (claimed, authJson) =>
      Effect.acquireUseRelease(
        // A home that cannot be made (no writable tmp dir) is a failed refresh, not a crash.
        Effect.try({
          try: () => provisionCodexHome({ authJson }),
          catch: (cause) => new SweepPassError({ sweep: "codex_provision", cause }),
        }),
        (provisioned) =>
          Effect.gen(function* () {
            const result = yield* fromPromise("codex_refresh", (signal) =>
              runCodexRefresh(provisioned.codexHome, signal),
            ).pipe(
              Effect.catch((cause) =>
                Effect.logWarning(`${describe}: the refresh did not complete.`, cause).pipe(
                  Effect.as(undefined),
                ),
              ),
            );

            const observed = yield* Effect.promise(() =>
              readCodexHomeAuthJson(provisioned.codexHome),
            );
            if (observed === undefined) {
              yield* Effect.logWarning(
                `${describe} failed-read: no readable auth.json after the refresh.`,
              );
              return "failed" as const;
            }

            const persisted = yield* persistCodexAuthJsonIfNewer({
              connectedAccountId: claimed.id,
              observedAuthJson: observed,
              credentialCipher,
              source: "keep-fresh sweeper",
              sourceRevision: claimed.credentialRevision,
            });

            if (persisted === "synced") {
              yield* pushRefreshedCopy({
                account: claimed,
                copyJson: codexAuthJsonCopy(observed),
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
                `${describe} refused: the provider refused the refresh for good — reconnect needed.`,
              );
              return "refused" as const;
            }
            return "failed" as const;
          }),
        (provisioned) => Effect.promise(() => removeCodexHome(provisioned.codexHome)),
      ),
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`${describe} failed: refresh crashed.`, Cause.fail(error)).pipe(
        Effect.as("failed" as const),
      ),
    ),
  );
});

export interface RefreshCodexSessionCredentialsOptions {
  readonly credentialCipher: CredentialCipherService;
  /** How the push reaches running workspaces (the worker's own target derivation). */
  readonly targetOptions?: SealantTargetDerivationOptions;
}

/**
 * One sweeper tick: scan active Codex auth-json accounts and refresh every one due. Returns the
 * number refreshed. Never rejects on per-account trouble; only infrastructure failures reject.
 */
export const refreshCodexSessionCredentials = Effect.fn("sealant.credential.codex_refresh_sweep")(
  function* (options: RefreshCodexSessionCredentialsOptions) {
    const accounts = yield* ConnectedAccountRepo;
    const syncs = yield* ConnectedAccountSyncRepo;
    const candidates = yield* accounts.listActiveByProviderKind({
      provider: "codex",
      kind: "auth-json",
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
                `keep-fresh sweeper: could not record the Codex refresh outcome for ${account.id}.`,
                Cause.fail(error),
              ),
            ),
          );
      }
    }
    return refreshed;
  },
);

export { refreshOneAccount as refreshCodexSessionAccount };
