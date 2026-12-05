import type { query } from "@anthropic-ai/claude-agent-sdk";
import type { EndpointUrl } from "@sealant/api-contracts";
import { Context, Effect } from "effect";

import type { Exchange } from "../exchange.js";
import { type SessionTurn } from "../session-state.js";

// ---------------------------------------------------------------------------------------------
// Service contract (contract first; live implementation below, composed at the boundary)
// ---------------------------------------------------------------------------------------------

export interface InferenceToolDefinition {
  readonly name: string;
  readonly description?: string | undefined;
  /** JSON Schema, passed to the model verbatim. */
  readonly inputSchema: unknown;
}

/**
 * How the exchange authenticates the official Claude Code runtime. Secrets are used ONLY for the
 * subprocess env (or the config dir the caller provisioned); never logged. Every variant carries
 * the caller's private `configDir`, which the CLI also gets as `HOME`: without it a refused login
 * falls back to the API host's own `~/.claude` login.
 */
export type InferenceAuth =
  | {
      /** Setup-token accounts: the documented `CLAUDE_CODE_OAUTH_TOKEN` env path. */
      readonly kind: "oauth-token";
      readonly configDir: string;
      readonly oauthToken: string;
    }
  | {
      /**
       * Session-file accounts: a caller-provisioned private config dir holding the decrypted
       * .credentials.json; the CLI reads it via `CLAUDE_CONFIG_DIR` and can rotate the session
       * in place.
       */
      readonly kind: "config-dir";
      readonly configDir: string;
    }
  | {
      readonly kind: "api-key";
      readonly configDir: string;
      readonly keyPath: string;
      /** The endpoint the key's requests go to, instead of Anthropic's. */
      readonly baseUrl?: EndpointUrl;
    };

export interface InferenceStartInput {
  /** Held by the live session until it ends; what it redacts is stripped from engine errors. */
  readonly exchange: Exchange;
  readonly auth: InferenceAuth;
  readonly prompt: string;
  readonly system?: string;
  readonly model?: string;
  readonly maxTurns?: number;
  readonly tools: readonly InferenceToolDefinition[];
  readonly responseFormat?: { readonly type: "json"; readonly schema?: unknown };
  /**
   * Invoked exactly once when the session ends — result delivered, engine failure, OR idle
   * expiry. Config-dir callers hook their read-back-and-persist + cleanup here (the CLI may have
   * rotated the session file even when the exchange failed). Fire-and-forget: errors are the
   * callback's own to swallow; they never affect the exchange result.
   */
  readonly onSessionEnd?: () => Promise<void>;
}

export interface InferenceContinueInput {
  readonly sessionId: string;
  readonly toolResults: readonly {
    readonly toolCallId: string;
    readonly content: string;
    readonly isError?: boolean | undefined;
  }[];
}

export interface InferenceEngineTurn {
  readonly sessionId: string;
  readonly turn: SessionTurn;
}

export class InferenceEngineError extends Error {
  override readonly name = "InferenceEngineError";
  readonly reason:
    | "auth-401"
    | "auth-words"
    | "session-not-found"
    | "bad-tool-result"
    | "timeout"
    | "engine";
  constructor(
    reason: InferenceEngineError["reason"],
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.reason = reason;
  }
}

export interface InferenceEngineService {
  /** The exchange a live session runs, until the session ends. */
  readonly exchange: (sessionId: string) => Exchange | undefined;
  readonly start: (
    input: InferenceStartInput,
  ) => Effect.Effect<InferenceEngineTurn, InferenceEngineError>;
  readonly continueSession: (
    input: InferenceContinueInput,
  ) => Effect.Effect<InferenceEngineTurn, InferenceEngineError>;
}

export class InferenceEngine extends Context.Service<InferenceEngine, InferenceEngineService>()(
  "@sealant/api/routes/inference/claude-engine/InferenceEngine",
) {}

/**
 * How the engine reaches Claude. Production uses the Agent SDK's `query` and the login's own
 * endpoint; tests swap in a fake `query` or send the CLI to a fake Anthropic API.
 */
export interface ClaudeEngineDriverShape {
  readonly query: typeof query;
  /** Tests only: the fake Anthropic API the CLI is sent to, unless the login has an endpoint. */
  readonly anthropicBaseUrl?: string;
}
