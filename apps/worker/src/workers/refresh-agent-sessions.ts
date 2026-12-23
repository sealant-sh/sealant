import { spawn } from "node:child_process";

import {
  CODEX_COPY_REFRESH_TOKEN,
  parseAgentAuthJson,
  parseAgentAuthPayload,
  type AgentAuthProvider,
  type CredentialCipherService,
  type provisionPiHome,
  type provisionOpencodeHome,
} from "@sealant/credentials";
import { ConnectedAccountRepo, ConnectedAccountSyncRepo, type ConnectedAccount } from "@sealant/db";
import type { persistPiAuthJsonIfNewer, SealantTargetDerivationOptions } from "@sealant/workspaces";
import { Clock, Effect } from "effect";

import { pushRefreshedCopy, refreshUnderClaim } from "./keep-fresh.js";

export const AGENT_SESSION_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const HORIZON = 24 * AGENT_SESSION_REFRESH_INTERVAL_MS;

interface Agent {
  readonly provider: AgentAuthProvider;
  readonly provision: typeof provisionPiHome | typeof provisionOpencodeHome;
  readonly copy: (raw: string) => string;
  readonly persist: typeof persistPiAuthJsonIfNewer;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

interface RefreshOptions {
  readonly credentialCipher: CredentialCipherService;
  readonly targetOptions?: SealantTargetDerivationOptions;
  readonly cliPath?: string;
}

/** Both CLIs may print secrets. Only the resulting file is evidence of a refresh. */
function runRefresh(
  agent: Agent,
  cli: string,
  session: ReturnType<Agent["provision"]>,
  signal: AbortSignal,
) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cli, agent.args, {
      cwd: session.home,
      env: { PATH: process.env.PATH, HOME: session.home, ...session.env, ...agent.env },
      stdio: "ignore",
      signal,
      timeout: 120_000,
      killSignal: "SIGKILL",
    });
    child.once("error", reject);
    child.once("close", () => resolve());
  });
}

export const refreshAgentSessions = (agent: Agent) =>
  Effect.fn("sealant.credential.agent_refresh_sweep", {
    attributes: { "sealant.credential.provider": agent.provider },
  })(function* (options: RefreshOptions) {
    const { provider } = agent;
    const { credentialCipher } = options;
    const accounts = yield* ConnectedAccountRepo;
    const syncs = yield* ConnectedAccountSyncRepo;
    const candidates = yield* accounts.listActiveByProviderKind({
      provider,
      kind: `${provider}-auth-json`,
    });
    const push = { provider, credentialCipher, targetOptions: options.targetOptions ?? {} };
    let refreshed = 0;
    for (const account of candidates) {
      const now = yield* Clock.currentTimeMillis;
      const describe = `${provider} keep-fresh sweeper: account ${account.id}`;
      const outcome = yield* refreshUnderClaim({
        account,
        now,
        describe,
        claimMs: 10 * 60_000,
        push,
        look: (row: ConnectedAccount) =>
          Effect.gen(function* () {
            if (row.provider !== provider || row.kind !== `${provider}-auth-json`)
              return { kind: "skipped" } as const;
            const plaintext = yield* credentialCipher.decrypt(row.encryptedPayload);
            const parsed = yield* Effect.try(() =>
              parseAgentAuthJson(provider, parseAgentAuthPayload(JSON.parse(plaintext)).authJson),
            );
            if (!parsed.valid || parsed.entry.refresh === CODEX_COPY_REFRESH_TOKEN)
              return { kind: "skipped" } as const;
            const { authJson } = parsed.payload;
            return parsed.entry.expires <= now + HORIZON
              ? ({ kind: "due", login: authJson } as const)
              : ({ kind: "fresh", copyJson: () => agent.copy(authJson) } as const);
          }),
        refresh: (claimed, authJson: string) =>
          Effect.acquireUseRelease(
            Effect.try(() => agent.provision(authJson)),
            (session) =>
              Effect.gen(function* () {
                yield* Effect.tryPromise((signal) =>
                  runRefresh(agent, options.cliPath ?? provider, session, signal),
                );
                const observedAuthJson = yield* Effect.try(session.read);
                const result = yield* agent.persist({
                  connectedAccountId: claimed.id,
                  credentialCipher,
                  sourceRevision: claimed.credentialRevision,
                  observedAuthJson,
                });
                if (result === "skipped-superseded") return "skipped" as const;
                if (result !== "synced") {
                  yield* Effect.logWarning(`${describe} did not refresh (${result}).`);
                  return "failed" as const;
                }
                yield* pushRefreshedCopy({
                  account: claimed,
                  copyJson: agent.copy(observedAuthJson),
                  push,
                  describe,
                });
                return "refreshed" as const;
              }),
            (session) =>
              Effect.try(session.remove).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "Could not remove a private login directory",
                }),
              ),
          ),
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning(`${describe} failed to refresh.`).pipe(Effect.as("failed" as const)),
        ),
      );
      if (outcome === "refreshed") refreshed++;
      if (outcome !== "skipped" && outcome !== "fresh") {
        yield* syncs
          .updateSyncState({ id: account.id, metadataPatch: { lastRefreshOutcome: outcome } })
          .pipe(
            Effect.ignore({ log: "Warn", message: `${describe} could not record the outcome.` }),
          );
      }
    }
    return refreshed;
  });
