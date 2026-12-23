import {
  claudeApiKeyUnsupported,
  claudeCredentialsFile,
  endpointKeyUnsupported,
  githubHostsYml,
  loginClassOf,
  parseConnectedAccountRef,
  parseStoredCredential,
  placedLoginOf,
  planCredentialInjections,
  type CredentialCipherService,
  type CredentialInjection,
  type ProviderCredentialPayload,
} from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  type ConnectedAccount,
  type WorkspaceLaunchCredentialInjection,
  ConnectedAccountSyncRepo,
} from "@sealant/db";
import type { NewWorkspace, WorkspaceCredentialsHome } from "@sealant/validators";
import { Cause, Effect } from "effect";

import { workspaceBuildJobProcessingError, toWorkspaceBuildJobProcessingError } from "./errors.js";
import { sealPlacedLogin } from "./placement-login.js";

/*
Connected-account credential resolution (design doc §6), sibling of
github-installation-auth-resolver.ts: blueprints carry only opaque `connected-account:<id>` refs;
just before launch the worker resolves each ref, decrypts the sealed payload, and expands it into
the injection plan the runtime adapter executes (env vars + in-container files). Any unusable ref
fails the launch LOUDLY — a workspace must never silently run without the auth it asked for.
*/

export interface ResolvedCredentialInjections {
  readonly credentialVersions: readonly { readonly id: string; readonly version: string }[];
  readonly injections: readonly CredentialInjection[];
  /**
   * Launch-time record of how each resolved account was injected (env vs file, copy or not),
   * persisted on the runtime instance row so a refreshed copy is pushed only where THIS workspace
   * was seeded with a file — not by the account's current payload shape, which a reconnect may
   * have switched while it runs.
   */
  readonly launchCredentialInjections: readonly WorkspaceLaunchCredentialInjection[];
}

export interface ResolveCredentialInjectionsInput {
  readonly blueprint: NewWorkspace;
  /**
   * Undefined when SEALANT_CREDENTIALS_KEY is not configured on the worker. Launching a blueprint
   * that carries credentialRefs without a cipher is a deployment misconfiguration and fails the
   * job visibly (mirrors the gitHubSourceIntegration-unavailable path).
   */
  readonly credentialCipher: CredentialCipherService | undefined;
  /**
   * Refreshes an Antigravity login that is about to expire, as the keep-fresh sweep would, before
   * its copy is planned: a login nobody used for hours is stale, and the sweep refreshes only
   * logins in use. The worker's refresher, which holds `agy`. Never fails. Absent: the login is
   * planned as stored.
   */
  readonly refreshAntigravityLogin?: (account: ConnectedAccount) => Effect.Effect<void>;
}

/** `$HOME/<file>` → `<home>/<file>`: where a launch with a `credentialsHome` writes a login. */
const HOME_PREFIX = "$HOME/";

const homeFile = (home: WorkspaceCredentialsHome, file: string, content: string) => ({
  kind: "file" as const,
  path: `${home.path}/${file}`,
  contentBase64: Buffer.from(content, "utf8").toString("base64"),
  mode: "600",
});

type LoginPlan =
  | { readonly kind: "planned"; readonly injections: readonly CredentialInjection[] }
  | { readonly kind: "unsupported"; readonly message: string };

/**
 * A launch's plan for one login. With a `credentialsHome` (docs/connected-accounts-design.md §6d)
 * every login is a file in that home, GitHub included (as the CLI's `hosts.yml`), and nothing rides
 * the environment.
 */
const planLogin = (
  credential: ProviderCredentialPayload,
  account: ConnectedAccount,
  home: WorkspaceCredentialsHome | undefined,
): LoginPlan => {
  const [provider, payload] = credential;
  switch (provider) {
    case "github": {
      if (home === undefined) {
        return { kind: "planned", injections: planCredentialInjections(provider, payload) };
      }
      const login = account.metadata?.["login"];
      const hostsYml = githubHostsYml(payload.token, typeof login === "string" ? login : undefined);
      return { kind: "planned", injections: [homeFile(home, ".config/gh/hosts.yml", hostsYml)] };
    }
    case "claude": {
      if ("apiKey" in payload) {
        return { kind: "unsupported", message: claudeApiKeyUnsupported(account.name) };
      }
      if (home === undefined) {
        return { kind: "planned", injections: planCredentialInjections(provider, payload) };
      }
      // A setup token too: the planner's variable would be everyone's in a shared executor.
      return {
        kind: "planned",
        injections: [homeFile(home, ".claude/.credentials.json", claudeCredentialsFile(payload))],
      };
    }
    case "codex": {
      if ("apiKey" in payload && payload.baseUrl !== undefined) {
        return { kind: "unsupported", message: endpointKeyUnsupported(account.name) };
      }
      const planned = planCredentialInjections(provider, payload);
      if (home === undefined) return { kind: "planned", injections: planned };
      return {
        kind: "planned",
        injections: planned.map((injection) => {
          if (injection.kind !== "file" || !injection.path.startsWith(HOME_PREFIX)) {
            throw new Error(
              `A ${provider} login planned outside $HOME cannot be written into a home.`,
            );
          }
          return { ...injection, path: `${home.path}/${injection.path.slice(HOME_PREFIX.length)}` };
        }),
      };
    }
    case "antigravity": {
      const planned = planCredentialInjections(provider, payload);
      if (home === undefined) return { kind: "planned", injections: planned };
      return {
        kind: "planned",
        injections: planned.map((injection) => {
          if (injection.kind !== "file" || !injection.path.startsWith(HOME_PREFIX)) {
            throw new Error(
              `A ${provider} login planned outside $HOME cannot be written into a home.`,
            );
          }
          return { ...injection, path: `${home.path}/${injection.path.slice(HOME_PREFIX.length)}` };
        }),
      };
    }
  }
};

/** Read `metadata.lastRefresh` defensively — metadata is a free-form Record<string, unknown>. */
export const readStoredCodexLastRefresh = (
  metadata: Record<string, unknown> | null | undefined,
): string | undefined => {
  const lastRefresh = metadata?.lastRefresh;

  return typeof lastRefresh === "string" && lastRefresh.length > 0 ? lastRefresh : undefined;
};

const describeRef = (provider: string, ref: string): string => {
  return `connected account ref '${ref}' (provider '${provider}')`;
};

const isUsableAccount = (account: ConnectedAccount): boolean => {
  return account.archivedAt === null && account.status !== "archived";
};

/**
 * Resolve the blueprint's `runtime.credentialRefs` into the launch injection plan.
 *
 * Every ref must resolve to an active connected account: missing, archived, or invalid accounts
 * fail with a typed {@link WorkspaceBuildJobProcessingError} naming the provider + ref so the
 * failure is actionable. `last_used_at` is stamped best-effort (bookkeeping must never fail a
 * launch).
 */
export const resolveCredentialInjections = Effect.fn("sealant.credential.resolve_injections")(
  function* (input: ResolveCredentialInjectionsInput) {
    const credentialRefs = input.blueprint.runtime.credentialRefs;

    if (credentialRefs.length === 0) {
      const empty: ResolvedCredentialInjections = {
        credentialVersions: [],
        injections: [],
        launchCredentialInjections: [],
      };
      return empty;
    }

    if (input.credentialCipher === undefined) {
      return yield* workspaceBuildJobProcessingError({
        errorCode: "credentials-key-unconfigured",
        message:
          "This workspace requests connected-account credentials, but SEALANT_CREDENTIALS_KEY is not configured on the worker, so they cannot be decrypted. Set SEALANT_CREDENTIALS_KEY (32 random bytes, base64) on the worker and retry.",
      });
    }

    const accounts = yield* ConnectedAccountRepo;
    const syncs = yield* ConnectedAccountSyncRepo;
    const injections: CredentialInjection[] = [];
    const launchCredentialInjections: WorkspaceLaunchCredentialInjection[] = [];
    const credentialVersions: { id: string; version: string }[] = [];

    for (const credentialRef of credentialRefs) {
      const connectedAccountId = parseConnectedAccountRef(credentialRef.ref);

      if (connectedAccountId === undefined) {
        return yield* workspaceBuildJobProcessingError({
          errorCode: "connected-account-ref-invalid",
          message: `Workspace ${describeRef(credentialRef.provider, credentialRef.ref)} is not a valid connected-account ref.`,
        });
      }

      const listed = yield* accounts
        .getById(connectedAccountId)
        .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
      const refresh = input.refreshAntigravityLogin;
      // Read again after the refresh: it may have stored a new login, or marked this one invalid.
      const account =
        refresh !== undefined &&
        listed !== undefined &&
        listed.provider === "antigravity" &&
        listed.status === "active" &&
        isUsableAccount(listed)
          ? yield* refresh(listed).pipe(
              Effect.andThen(() => accounts.getById(listed.id)),
              Effect.mapError(toWorkspaceBuildJobProcessingError),
            )
          : listed;

      if (account === undefined || !isUsableAccount(account)) {
        return yield* workspaceBuildJobProcessingError({
          errorCode: "connected-account-unavailable",
          message: `Workspace ${describeRef(credentialRef.provider, credentialRef.ref)} does not resolve to an active connected account. Reconnect the account and launch again.`,
        });
      }

      if (account.provider !== credentialRef.provider) {
        return yield* workspaceBuildJobProcessingError({
          errorCode: "connected-account-provider-mismatch",
          message: `Workspace ${describeRef(credentialRef.provider, credentialRef.ref)} resolves to a '${account.provider}' account; the blueprint expected '${credentialRef.provider}'.`,
        });
      }

      if (account.status === "invalid") {
        return yield* workspaceBuildJobProcessingError({
          errorCode: "connected-account-invalid",
          message: `Workspace ${describeRef(credentialRef.provider, credentialRef.ref)} points at a credential that has been marked invalid. Reconnect the '${credentialRef.provider}' account and launch again.`,
        });
      }

      const plaintext = yield* input.credentialCipher
        .decrypt(account.encryptedPayload)
        .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));

      const credentialsHome = input.blueprint.runtime.credentialsHome;
      const { credential, plan, placedLogin } = yield* Effect.try({
        try: () => {
          const stored = parseStoredCredential(credentialRef.provider, plaintext);
          return {
            credential: stored,
            plan: planLogin(stored, account, credentialsHome),
            placedLogin: credentialsHome === undefined ? undefined : placedLoginOf(...stored),
          };
        },
        catch: (cause) =>
          workspaceBuildJobProcessingError({
            errorCode: "connected-account-payload-invalid",
            message: `Workspace ${describeRef(credentialRef.provider, credentialRef.ref)} decrypted to an unusable payload. Reconnect the account to store a fresh credential.`,
            cause,
          }),
      });
      if (plan.kind === "unsupported") {
        return yield* workspaceBuildJobProcessingError({
          errorCode: "connected-account-unsupported",
          message: plan.message,
        });
      }
      const homeLogin =
        placedLogin === undefined
          ? undefined
          : yield* sealPlacedLogin(input.credentialCipher, placedLogin).pipe(
              Effect.mapError(toWorkspaceBuildJobProcessingError),
            );
      const planned = plan.injections;

      injections.push(...planned);
      credentialVersions.push({ id: account.id, version: String(account.credentialRevision) });
      const login = loginClassOf(...credential);
      const fileInjected = planned.some((injection) => injection.kind === "file");
      const entry = {
        provider: credentialRef.provider,
        connectedAccountId: account.id,
        injection: fileInjected ? ("file" as const) : ("env" as const),
        // Every Claude/Codex/Antigravity FILE planCredentialInjections writes is a copy that cannot refresh.
        ...(fileInjected &&
        (credentialRef.provider === "claude" ||
          credentialRef.provider === "codex" ||
          credentialRef.provider === "antigravity")
          ? { copy: true }
          : {}),
        ...(login === undefined ? {} : { login }),
      };
      launchCredentialInjections.push(
        credentialsHome === undefined || homeLogin === undefined
          ? entry
          : {
              ...entry,
              home: credentialsHome.path,
              placed: { login: homeLogin, revision: account.credentialRevision },
            },
      );

      // Best-effort usage stamp: bookkeeping must never fail a launch.
      yield* syncs.updateSyncState({ id: account.id, lastUsedAt: new Date() }).pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            `Failed to stamp last_used_at for connected account ${account.id}; continuing.`,
            Cause.fail(error),
          ),
        ),
        Effect.asVoid,
      );
    }

    const resolved: ResolvedCredentialInjections = {
      credentialVersions,
      injections,
      launchCredentialInjections,
    };
    return resolved;
  },
);
