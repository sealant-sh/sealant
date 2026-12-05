/**
 * The Claude inference engine — runs the exchange through the OFFICIAL Claude Agent SDK.
 *
 * COMPLIANCE (docs/connected-accounts-design.md §2/§9, load-bearing): the stored subscription
 * credential is consumed exactly the way Anthropic documents for third parties — through the
 * environment of the official Claude Code runtime, which the Agent SDK spawns and drives. Every
 * exchange runs with a private per-invocation directory as both `CLAUDE_CONFIG_DIR` and `HOME`,
 * holding no login but the resolved account's: setup tokens ride `CLAUDE_CODE_OAUTH_TOKEN` over an
 * empty one; session credential files are materialized into it (0700 dir / 0600 file) so the
 * official CLI reads the file itself AND can rotate the session with its refresh token — the
 * control plane never calls Anthropic's token endpoint. This module NEVER calls a model API
 * directly, never logs the token, and builds the subprocess env from an allowlist
 * ({@link providerCliEnv}), so no ambient key, cloud-provider switch or base URL can make the
 * exchange bill a different identity than the resolved connected account.
 *
 * Caller-defined tools are exposed to the model through an in-process MCP server registered with
 * the caller's JSON schemas VERBATIM (the low-level @modelcontextprotocol/sdk server — the agent
 * SDK's `tool()` helper would force a Zod re-modeling). Tool handlers PARK on the session state
 * until the caller posts results over HTTP — that is the caller-executed multi-turn tool loop.
 * Built-in Claude Code tools are disabled wholesale (`tools: []`): this endpoint is inference, not
 * an agent workspace, and nothing may touch the control plane's filesystem or network on the
 * model's behalf.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";

import {
  query,
  type SDKAssistantMessageError,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { EndpointUrl } from "@sealant/api-contracts";
import { resolveClaudeCodeExecutable } from "@sealant/credentials";
import {
  Cause,
  Config,
  Context,
  Duration,
  Effect,
  Layer,
  Predicate,
  Schedule,
  type Scope,
} from "effect";

import type { Exchange } from "./exchange.js";
import {
  InferenceSessionState,
  SessionTurnTimeoutError,
  type SessionTurn,
  type ToolResultInput,
} from "./session-state.js";
import { extractJson, providerCliEnv, soundsLikeAuthFailure } from "./support.js";

const CALLER_SERVER_NAME = "caller";
const DEFAULT_MAX_TURNS = 16;
/** How long one respond call waits for the model's next turn before giving up. */
const TURN_TIMEOUT_MS = 5 * 60 * 1_000;
/** Idle sessions (caller never posted tool results back) are reaped after this. */
const SESSION_IDLE_TTL_MS = 10 * 60 * 1_000;
const SWEEP_INTERVAL_MS = 60 * 1_000;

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
  "@sealant/api/InferenceEngine",
) {}

// ---------------------------------------------------------------------------------------------
// Live implementation
// ---------------------------------------------------------------------------------------------

/**
 * An MCP server exposing the caller's tools with their JSON schemas verbatim. Handlers park on the
 * session until the caller posts results back over HTTP.
 */
const buildCallerToolServer = (
  state: InferenceSessionState,
  tools: readonly InferenceToolDefinition[],
): McpServer => {
  const server = new McpServer(
    { name: CALLER_SERVER_NAME, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: Predicate.isObject(tool.inputSchema) ? tool.inputSchema : { type: "object" },
    })),
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const result: ToolResultInput = await state.park(
      request.params.name,
      request.params.arguments ?? {},
    );
    return {
      content: [{ type: "text", text: result.content }],
      isError: result.isError,
    };
  });
  return server;
};

/** A key's own endpoint wins over the engine's: its key is never sent anywhere else. */
const baseUrlOf = (auth: InferenceAuth, anthropicBaseUrl: string | undefined) =>
  (auth.kind === "api-key" ? auth.baseUrl : undefined) ?? anthropicBaseUrl;

const buildEnv = (auth: InferenceAuth, anthropicBaseUrl: string | undefined) => {
  const baseUrl = baseUrlOf(auth, anthropicBaseUrl);
  return providerCliEnv({
    CLAUDE_CONFIG_DIR: auth.configDir,
    HOME: auth.configDir,
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_AGENT_SDK_CLIENT_APP: "sealant-control-plane",
    ...(auth.kind === "oauth-token" ? { CLAUDE_CODE_OAUTH_TOKEN: auth.oauthToken } : {}),
    ...(baseUrl === undefined ? {} : { ANTHROPIC_BASE_URL: baseUrl }),
  });
};

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

const authSettings = (auth: InferenceAuth) =>
  auth.kind === "api-key" ? { settings: { apiKeyHelper: `cat ${shellQuote(auth.keyPath)}` } } : {};

/**
 * The CLI also sets `authentication_failed` from words alone (any error whose message mentions
 * `x-api-key`), so without a 401 status it counts only as auth words.
 */
const turnFailure = (
  status: number | null | undefined,
  assistantError: SDKAssistantMessageError | undefined,
  detail: string,
  redact: (text: string) => string,
): InferenceEngineError => {
  if (status === 401) {
    return new InferenceEngineError("auth-401", "Inference failed: the provider answered 401.");
  }
  if (assistantError === "authentication_failed") {
    return new InferenceEngineError(
      "auth-words",
      detail.length > 0 ? redact(detail) : "authentication_failed",
    );
  }
  return assistantError === undefined
    ? toEngineError(new Error(detail), redact)
    : new InferenceEngineError("engine", `Inference failed: ${assistantError}`);
};

const toEngineError = (error: unknown, redact: (text: string) => string): InferenceEngineError => {
  if (error instanceof InferenceEngineError) {
    return error;
  }
  if (error instanceof SessionTurnTimeoutError) {
    return new InferenceEngineError("timeout", error.message);
  }
  const raw = error instanceof Error ? error.message : String(error);
  const message = redact(raw);
  return soundsLikeAuthFailure(message)
    ? new InferenceEngineError("auth-words", message, { cause: error })
    : new InferenceEngineError("engine", message, { cause: error });
};

interface LiveSession {
  readonly exchange: Exchange;
  readonly state: InferenceSessionState;
  readonly close: () => void;
  readonly exited: () => Promise<void>;
  readonly onSessionEnd: (() => Promise<void>) | undefined;
}

/** Fire-and-forget: the exchange result never waits on, or fails because of, the hook. */
const runSessionEnd = (onSessionEnd: (() => Promise<void>) | undefined): void => {
  void onSessionEnd?.().catch((error: unknown) => {
    console.warn("Inference onSessionEnd hook failed", { error });
  });
};

/**
 * How the engine reaches Claude. Production uses the Agent SDK's `query` and the login's own
 * endpoint; tests swap in a fake `query` or send the CLI to a fake Anthropic API.
 */
export interface ClaudeEngineDriverShape {
  readonly query: typeof query;
  /** Tests only: the fake Anthropic API the CLI is sent to, unless the login has an endpoint. */
  readonly anthropicBaseUrl?: string;
}

export const ClaudeEngineDriver = Context.Reference<ClaudeEngineDriverShape>(
  "@sealant/api/routes/inference/claude-engine/ClaudeEngineDriver",
  { defaultValue: () => ({ query }) },
);

/** The engine's timings, with production defaults; tests shorten them through a `ConfigProvider`. */
export const ClaudeEngineConfig: Config.Config<{
  readonly turnTimeoutMs: number;
  readonly sessionIdleTtlMs: number;
  readonly sweepIntervalMs: number;
}> = Config.all({
  turnTimeoutMs: Config.Int("SEALANT_INFERENCE_TURN_TIMEOUT_MS").pipe(
    Config.withDefault(TURN_TIMEOUT_MS),
  ),
  sessionIdleTtlMs: Config.Int("SEALANT_INFERENCE_SESSION_IDLE_TTL_MS").pipe(
    Config.withDefault(SESSION_IDLE_TTL_MS),
  ),
  sweepIntervalMs: Config.Int("SEALANT_INFERENCE_SWEEP_INTERVAL_MS").pipe(
    Config.withDefault(SWEEP_INTERVAL_MS),
  ),
});

/**
 * Builds the engine in the caller's scope: the idle sweeper runs as a fiber of that scope, and
 * closing the scope ends every exchange still open (its CLI closed, its end-of-session hook run).
 */
const make: Effect.Effect<InferenceEngineService, Config.ConfigError, Scope.Scope> = Effect.gen(
  function* () {
    const options = yield* ClaudeEngineDriver;
    const runQuery = options.query;
    const { turnTimeoutMs, sessionIdleTtlMs, sweepIntervalMs } = yield* ClaudeEngineConfig;
    const sessions = new Map<string, LiveSession>();

    const dropSession = (id: string): void => {
      const session = sessions.get(id);
      if (session !== undefined) {
        sessions.delete(id);
        session.close();
        // The CLI writes its transcript into the config dir while it shuts down (observed on
        // 2.1.201), so a hook that removes the dir waits for the process to exit.
        void session.exited().then(() => runSessionEnd(session.onSessionEnd));
      }
    };

    // Session state stamps activity with the wall clock (`Date.now`), so expiry is judged by it too.
    const sweepIdle = Effect.sync(() => {
      const now = Date.now();
      for (const [id, session] of sessions) {
        if (now - session.state.lastActivityAt > sessionIdleTtlMs) {
          session.state.expire("Inference session expired after inactivity.");
          dropSession(id);
        }
      }
    });

    yield* sweepIdle.pipe(
      Effect.repeat(Schedule.spaced(Duration.millis(sweepIntervalMs))),
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logError("Inference session sweeper stopped", cause),
      ),
      Effect.forkScoped,
    );

    // Closing the engine ends every exchange it still holds, as idle expiry would.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const [id, session] of sessions) {
          session.state.expire("Inference engine shut down.");
          dropSession(id);
        }
      }),
    );

    const startExchange = async (
      input: InferenceStartInput,
      signal: AbortSignal,
    ): Promise<InferenceEngineTurn> => {
      const sessionId = `inf_${randomUUID()}`;
      const state = new InferenceSessionState(sessionId);

      const nativeSchema =
        input.responseFormat?.type === "json" && Predicate.isObject(input.responseFormat.schema)
          ? input.responseFormat.schema
          : undefined;
      const useNativeStructuredOutput = nativeSchema !== undefined;
      const jsonByInstruction = input.responseFormat?.type === "json" && !useNativeStructuredOutput;

      const system = [
        ...(input.system === undefined ? [] : [input.system]),
        ...(jsonByInstruction
          ? [
              "Respond ONLY with a single valid JSON value — no prose, no markdown fences around anything else.",
            ]
          : []),
      ].join("\n\n");

      let exited: Promise<void> = Promise.resolve();
      const spawnClaudeCodeProcess = (spawnOptions: SpawnOptions) => {
        const child = spawn(spawnOptions.command, spawnOptions.args, {
          cwd: spawnOptions.cwd,
          env: spawnOptions.env,
          signal: spawnOptions.signal,
          stdio: ["pipe", "pipe", "ignore"],
        });
        exited = new Promise((resolve) => {
          child.once("exit", () => resolve());
          child.once("error", () => resolve());
        });
        return child;
      };

      let messages: ReturnType<typeof query>;
      try {
        const pathToClaudeCodeExecutable = resolveClaudeCodeExecutable(import.meta.url);
        messages = runQuery({
          prompt: input.prompt,
          options: {
            pathToClaudeCodeExecutable,
            spawnClaudeCodeProcess,
            env: buildEnv(input.auth, options.anthropicBaseUrl),
            ...authSettings(input.auth),
            cwd: tmpdir(),
            // Inference, not an agent workspace: no built-in tools, no filesystem settings, no partials.
            tools: [],
            settingSources: [],
            includePartialMessages: false,
            ...(system.length > 0 ? { systemPrompt: system } : {}),
            ...(input.model === undefined ? {} : { model: input.model }),
            maxTurns: input.maxTurns ?? DEFAULT_MAX_TURNS,
            mcpServers: {
              [CALLER_SERVER_NAME]: {
                type: "sdk",
                name: CALLER_SERVER_NAME,
                instance: buildCallerToolServer(state, input.tools),
              },
            },
            // Auto-approve exactly the caller's tools; nothing else exists to approve.
            allowedTools: input.tools.map((tool) => `mcp__${CALLER_SERVER_NAME}__${tool.name}`),
            ...(nativeSchema === undefined
              ? {}
              : { outputFormat: { type: "json_schema" as const, schema: nativeSchema } }),
          },
        });
      } catch (error) {
        runSessionEnd(input.onSessionEnd);
        throw toEngineError(error, input.exchange.redact);
      }

      sessions.set(sessionId, {
        exchange: input.exchange,
        state,
        close: () => messages.close(),
        exited: () => exited,
        onSessionEnd: input.onSessionEnd,
      });

      // Drive the exchange in the background; the session state is the rendezvous point.
      void (async () => {
        try {
          let assistantError: SDKAssistantMessageError | undefined;
          for await (const message of messages) {
            // The CLI retries a 401 and reruns a key's helper, which reads the same file, so a key's
            // first 401 settles the exchange instead of waiting out the backoff. A setup token is
            // judged by the final answer: the CLI's retry can still succeed on it.
            if (
              input.auth.kind === "api-key" &&
              message.type === "system" &&
              message.subtype === "api_retry" &&
              message.error_status === 401
            ) {
              state.fail(turnFailure(401, assistantError, "", input.exchange.redact));
            }
            if (message.type === "assistant" && message.error !== undefined) {
              assistantError = message.error;
            }
            if (message.type !== "result") {
              continue;
            }
            if (message.subtype === "success" && !message.is_error) {
              const json = useNativeStructuredOutput
                ? message.structured_output
                : jsonByInstruction
                  ? extractJson(message.result)
                  : undefined;
              state.finish({
                text: message.result,
                ...(json === undefined ? {} : { json }),
                usage: {
                  inputTokens: message.usage.input_tokens,
                  outputTokens: message.usage.output_tokens,
                },
              });
            } else if (message.subtype === "success") {
              state.fail(
                turnFailure(
                  message.api_error_status,
                  assistantError,
                  message.result,
                  input.exchange.redact,
                ),
              );
            } else {
              const detail =
                message.errors.length > 0 ? message.errors.join("; ") : message.subtype;
              state.fail(turnFailure(undefined, assistantError, detail, input.exchange.redact));
            }
          }
          if (!state.isSettled) {
            state.fail(
              new InferenceEngineError("engine", "Inference ended without producing a result."),
            );
          }
        } catch (error) {
          state.fail(toEngineError(error, input.exchange.redact));
        }
      })();

      return awaitTurn(sessionId, state, input.exchange.redact, signal);
    };

    /**
     * Waits for the session's next turn. A caller that goes away mid-wait (its request interrupted)
     * ends the session: the turn it was waiting for has nobody left to receive it.
     */
    const awaitTurn = async (
      sessionId: string,
      state: InferenceSessionState,
      redact: (text: string) => string,
      signal: AbortSignal,
    ): Promise<InferenceEngineTurn> => {
      const abandon = (): void => {
        state.expire("Inference exchange abandoned by its caller.");
        dropSession(sessionId);
      };
      if (signal.aborted) {
        abandon();
        throw signal.reason;
      }
      signal.addEventListener("abort", abandon, { once: true });
      try {
        const turn = await state.nextTurn(turnTimeoutMs);
        if (turn.type === "done") {
          dropSession(sessionId);
        }
        return { sessionId, turn };
      } catch (error) {
        state.expire("Inference exchange failed.");
        dropSession(sessionId);
        throw toEngineError(error, redact);
      } finally {
        signal.removeEventListener("abort", abandon);
      }
    };

    const continueExchange = async (
      input: InferenceContinueInput,
      signal: AbortSignal,
    ): Promise<InferenceEngineTurn> => {
      const session = sessions.get(input.sessionId);
      if (session === undefined) {
        throw new InferenceEngineError(
          "session-not-found",
          `Inference session not found (or expired): ${input.sessionId}. Start the exchange over.`,
        );
      }
      const refused = session.state.resolveToolResults(
        input.toolResults.map((result) => ({
          toolCallId: result.toolCallId,
          result: { content: result.content, isError: result.isError === true },
        })),
      );
      if (refused.length > 0) {
        throw new InferenceEngineError(
          "bad-tool-result",
          `Unknown, repeated or already-settled toolCallId: ${refused.join(", ")}. No result was delivered.`,
        );
      }
      return awaitTurn(input.sessionId, session.state, session.exchange.redact, signal);
    };

    return {
      exchange: (sessionId) => sessions.get(sessionId)?.exchange,
      start: (input) =>
        Effect.tryPromise({
          try: (signal) => startExchange(input, signal),
          catch: (error) => toEngineError(error, input.exchange.redact),
        }),
      continueSession: (input) =>
        Effect.tryPromise({
          try: (signal) => continueExchange(input, signal),
          catch: (error) =>
            toEngineError(
              error,
              sessions.get(input.sessionId)?.exchange.redact ?? ((text: string) => text),
            ),
        }),
    };
  },
);

export const InferenceEngineLive: Layer.Layer<InferenceEngine, Config.ConfigError> = Layer.effect(
  InferenceEngine,
  make,
);
