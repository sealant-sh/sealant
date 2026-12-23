import {
  antigravityTokenCopy,
  claudeCredentialsCopy,
  claudeSetupTokenCredentials,
  codexLoginFile,
  piAuthJsonCopy,
  opencodeAuthJsonCopy,
} from "./copies.js";
import { agentAuthKeys } from "./payloads.js";
import type {
  AgentAuthPayload,
  AntigravityTokenPayload,
  ClaudeSubscriptionPayload,
  CodexCredentialPayload,
  GitHubCredentialPayload,
} from "./payloads.js";

/*
Pure injection planner (design doc §4/§6): decrypted provider payload -> the plan the runtime
adapter executes at launch. Env entries join the container's `-e` args; file entries are written
via `docker exec` with content piped over stdin ($HOME expansion happens inside the container
shell, which is why the path literally contains `$HOME/`).
*/

export type CredentialInjection =
  | { readonly kind: "env"; readonly key: string; readonly value: string }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly contentBase64: string;
      readonly mode: string;
    };

export const CLAUDE_OAUTH_TOKEN_ENV_KEY = "CLAUDE_CODE_OAUTH_TOKEN";
export const CLAUDE_CREDENTIALS_JSON_PATH = "$HOME/.claude/.credentials.json";
export const PI_AUTH_JSON_PATH = "$HOME/.pi/agent/auth.json";
export const OPENCODE_AUTH_JSON_PATH = "$HOME/.local/share/opencode/auth.json";
export const CODEX_AUTH_JSON_PATH = "$HOME/.codex/auth.json";
export const ANTIGRAVITY_TOKEN_PATH = "$HOME/.gemini/antigravity-cli/antigravity-oauth-token";
export const GITHUB_TOKEN_ENV_KEYS = ["GITHUB_TOKEN", "GH_TOKEN"] as const;

export const claudeApiKeyUnsupported = (accountName: string): string =>
  `Connected claude account "${accountName}" holds an API key. Sealant places a Claude API key only through a credentials put into a person's home, never at $HOME or in a launch: choose a Claude subscription login here. Nothing was written.`;

export const endpointKeyUnsupported = (accountName: string): string =>
  `Connected codex account "${accountName}" holds an API key whose requests go to a custom endpoint. A launch writes only the key, so the key would reach the provider's own endpoint instead: Sealant places it only through a credentials put into a person's home, whose receipt carries the endpoint. Nothing was written.`;

type PlanCredentialInjectionsArgs =
  | readonly ["claude", ClaudeSubscriptionPayload]
  | readonly ["codex", CodexCredentialPayload]
  | readonly ["pi" | "opencode", AgentAuthPayload]
  | readonly ["github", GitHubCredentialPayload]
  | readonly ["antigravity", AntigravityTokenPayload];

export const agentAuthFile = (provider: keyof typeof agentAuthKeys, entry: string): string =>
  JSON.stringify({ [agentAuthKeys[provider]]: JSON.parse(entry) });

export const planCredentialInjections = (
  ...args: PlanCredentialInjectionsArgs
): readonly CredentialInjection[] => {
  const [provider, payload] = args;

  switch (provider) {
    case "claude": {
      // Shape dispatch (not the db `kind` column): a setup-token rides the documented env var; a
      // session credentials file is materialized exactly like codex's auth.json so the official
      // CLI treats it as its own login — as a copy it cannot refresh (§6a "One refresher").
      if ("token" in payload) {
        return [{ kind: "env", key: CLAUDE_OAUTH_TOKEN_ENV_KEY, value: payload.token }];
      }

      return [
        {
          kind: "file",
          path: CLAUDE_CREDENTIALS_JSON_PATH,
          // A copy without the refresh token: only the keep-fresh worker refreshes (§6a).
          contentBase64: Buffer.from(
            claudeCredentialsCopy(payload.credentialsJson),
            "utf8",
          ).toString("base64"),
          mode: "600",
        },
      ];
    }
    case "codex": {
      return [
        {
          kind: "file",
          path: CODEX_AUTH_JSON_PATH,
          contentBase64: Buffer.from(codexLoginFile(payload), "utf8").toString("base64"),
          mode: "600",
        },
      ];
    }
    case "pi":
    case "opencode": {
      const copy = provider === "pi" ? piAuthJsonCopy : opencodeAuthJsonCopy;
      return [
        {
          kind: "file",
          path: provider === "pi" ? PI_AUTH_JSON_PATH : OPENCODE_AUTH_JSON_PATH,
          contentBase64: Buffer.from(agentAuthFile(provider, copy(payload.authJson))).toString(
            "base64",
          ),
          mode: "600",
        },
      ];
    }
    case "github": {
      return GITHUB_TOKEN_ENV_KEYS.map((key) => ({
        kind: "env",
        key,
        value: payload.token,
      }));
    }
    case "antigravity": {
      return [
        {
          kind: "file",
          path: ANTIGRAVITY_TOKEN_PATH,
          // A copy without refresh_token: only the keep-fresh worker refreshes (§6a).
          contentBase64: Buffer.from(antigravityTokenCopy(payload.tokenJson), "utf8").toString(
            "base64",
          ),
          mode: "600",
        },
      ];
    }
  }
};

/**
 * A Claude login as the credentials file, whichever shape it is stored in: a session file as the
 * copy a launch writes (no refresh token, §6a), a setup token as the file Claude Code builds for
 * itself from `CLAUDE_CODE_OAUTH_TOKEN` (§6b). Where logins go into a home (one person's, in an
 * executor several people share), a variable would be one value for the whole container, so the
 * file is what is written; a launch at `$HOME` keeps the planner's variable for a setup token.
 */
export const claudeCredentialsFile = (payload: ClaudeSubscriptionPayload): string =>
  "token" in payload
    ? claudeSetupTokenCredentials(payload.token)
    : claudeCredentialsCopy(payload.credentialsJson);

// ---------------------------------------------------------------------------
// Blueprint credential refs — blueprints never carry secret material, only
// opaque `connected-account:<id>` refs the worker resolves and decrypts just
// before launch (mirrors the github-installation-repository authRef pattern).
// ---------------------------------------------------------------------------

export const CONNECTED_ACCOUNT_REF_PREFIX = "connected-account:";

export const createConnectedAccountRef = (connectedAccountId: string): string => {
  return `${CONNECTED_ACCOUNT_REF_PREFIX}${connectedAccountId}`;
};

export const parseConnectedAccountRef = (ref: string | undefined): string | undefined => {
  if (
    ref === undefined ||
    !ref.startsWith(CONNECTED_ACCOUNT_REF_PREFIX) ||
    ref.length <= CONNECTED_ACCOUNT_REF_PREFIX.length
  ) {
    return undefined;
  }

  return ref.slice(CONNECTED_ACCOUNT_REF_PREFIX.length);
};
