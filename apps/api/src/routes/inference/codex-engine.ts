/**
 * The Codex inference engine — runs the exchange through the OFFICIAL Codex CLI.
 *
 * COMPLIANCE (docs/connected-accounts-design.md §2 codex, load-bearing): the stored subscription
 * credential is consumed exactly the way OpenAI documents for third parties — through the official
 * Codex runtime, pointed at a control-plane-provisioned private CODEX_HOME holding the decrypted
 * auth.json (0700 dir / 0600 file). The CLI reads the file itself AND can rotate the session with
 * its refresh token — the control plane never calls OpenAI's token endpoint. This module NEVER
 * calls a model API directly, never logs token material, and builds the subprocess env from an
 * allowlist ({@link providerCliEnv}), so no ambient key or base URL can make the exchange bill a
 * different identity than the resolved connected account.
 *
 * `codex exec --json` reports a failed turn in words only (`turn.failed` carries `error.message`,
 * no status), so an auth failure here is at most `auth-words`: it never marks a key invalid.
 *
 * Differences from the claude engine, both deliberate:
 * - Tool-less v1: codex has no in-process MCP transport, so caller-defined tools are rejected at
 *   the route (the park-for-results session state is unused here). Every exchange is a single
 *   spawn that settles in one turn — no session map, `inf_` session ids exist only for response
 *   shape parity.
 * - The claude engine disables built-in tools wholesale (`tools: []`); codex's shell tool cannot
 *   be disabled outright, so the compensations are `--sandbox read-only`, an empty scratch cwd,
 *   `--ephemeral` (no session files persisted), and `--ignore-user-config` (auth still comes from
 *   CODEX_HOME; nothing else does). A key on an endpoint instead runs on the one config.toml this
 *   engine writes into CODEX_HOME, naming that endpoint.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EndpointUrl } from "@sealant/api-contracts";
import { Config, Context, Effect, Layer, Predicate } from "effect";

import { InferenceEngineError, type InferenceEngineTurn } from "./claude-engine.js";
import { extractJson, providerCliEnv, soundsLikeAuthFailure } from "./support.js";

/** How long one exchange waits for the CLI to settle before the subprocess is killed. */
const EXCHANGE_TIMEOUT_MS = 5 * 60 * 1_000;
/** Bounded stderr capture — enough to diagnose, never a transcript. */
const STDERR_TAIL_LIMIT = 4_000;

// ---------------------------------------------------------------------------------------------
// Service contract (contract first; live implementation below, composed at the boundary)
// ---------------------------------------------------------------------------------------------

export interface CodexInferenceStartInput {
  /** A provisioned private home dir holding the decrypted auth.json (see @sealant/credentials). */
  readonly codexHome: string;
  /**
   * The endpoint an API key's requests go to, instead of OpenAI's. Only beside an auth.json that
   * holds a key: the CLI sends that key to it as a bearer token.
   */
  readonly endpoint?: EndpointUrl;
  /** Strips the login's secrets and its endpoint's URL from any outbound error text. */
  readonly redact: (text: string) => string;
  readonly prompt: string;
  readonly system?: string;
  /** Passed verbatim to `-m` — an opaque model id, never validated here. */
  readonly model?: string;
  readonly responseFormat?: { readonly type: "json"; readonly schema?: unknown };
  /**
   * Invoked exactly once when the exchange ends — success OR failure. Callers hook their
   * read-back-and-persist + cleanup here (the CLI may have rotated auth.json even when the
   * exchange failed). Fire-and-forget: errors are the callback's own to swallow.
   */
  readonly onSessionEnd?: () => Promise<void>;
}

export interface CodexInferenceEngineService {
  readonly start: (
    input: CodexInferenceStartInput,
  ) => Effect.Effect<InferenceEngineTurn, InferenceEngineError>;
}

export class CodexInferenceEngine extends Context.Service<
  CodexInferenceEngine,
  CodexInferenceEngineService
>()("@sealant/api/CodexInferenceEngine") {}

// ---------------------------------------------------------------------------------------------
// Live implementation
// ---------------------------------------------------------------------------------------------

/**
 * The official CLI's JS launcher, resolved the way the production bundle will resolve it (see
 * apps/api/Dockerfile's staging assert). Resolved lazily so test layers that inject a command
 * never require the package at import time.
 */
const defaultCommand = (): readonly string[] => {
  const require = createRequire(import.meta.url);
  return [process.execPath, require.resolve("@openai/codex/bin/codex.js")];
};

const buildEnv = (codexHome: string) => providerCliEnv({ CODEX_HOME: codexHome, HOME: codexHome });

/**
 * The CLI's config for an endpoint, observed on 0.148.0 and 0.160.1. `requires_openai_auth` makes a
 * custom provider send the auth.json key as its bearer token (without it, no Authorization header);
 * the provider must not be named "OpenAI", and `OPENAI_BASE_URL` is not read. A dead endpoint
 * otherwise retries forever.
 */
export const codexEndpointConfig = (endpoint: EndpointUrl): string =>
  [
    `model_provider = "custom-endpoint"`,
    `[model_providers.custom-endpoint]`,
    `name = "Custom endpoint"`,
    `base_url = ${JSON.stringify(endpoint)}`,
    `wire_api = "responses"`,
    `requires_openai_auth = true`,
    `[features]`,
    `unbounded_connection_retries = false`,
    `[analytics]`,
    `enabled = false`,
    ``,
  ].join("\n");

interface ParsedExchange {
  text: string | undefined;
  usage: { inputTokens: number; outputTokens: number } | undefined;
  errorDetail: string | undefined;
}

/** Folds one `--json` JSONL stdout line into the exchange state. Unknown events are ignored. */
const foldEventLine = (state: ParsedExchange, line: string): void => {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (!Predicate.isObject(event)) {
    return;
  }
  const record = event;

  if (record.type === "item.completed") {
    const item = record.item;
    if (
      Predicate.isObject(item) &&
      item.type === "agent_message" &&
      typeof item.text === "string"
    ) {
      state.text = item.text;
    }
    return;
  }

  if (record.type === "turn.completed") {
    const usage = record.usage;
    if (Predicate.isObject(usage)) {
      const inputTokens = usage.input_tokens;
      const outputTokens = usage.output_tokens;
      if (typeof inputTokens === "number" && typeof outputTokens === "number") {
        state.usage = { inputTokens, outputTokens };
      }
    }
    return;
  }

  if (record.type === "error" && typeof record.message === "string") {
    state.errorDetail = record.message;
    return;
  }

  if (record.type === "turn.failed") {
    const error = record.error;
    if (
      typeof error === "object" &&
      error !== null &&
      "message" in error &&
      typeof error.message === "string"
    ) {
      state.errorDetail = error.message;
    }
  }
};

const startExchange = async (
  input: CodexInferenceStartInput,
  command: readonly string[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<InferenceEngineTurn> => {
  const sessionId = `inf_${randomUUID()}`;

  // Empty scratch cwd: the sandboxed shell tool has nothing to read, and the schema file (when
  // native structured output is requested) lives — and dies — with it.
  const scratchDir = mkdtempSync(join(tmpdir(), "sealant-codex-cwd-"));

  const useNativeStructuredOutput =
    input.responseFormat?.type === "json" &&
    typeof input.responseFormat.schema === "object" &&
    input.responseFormat.schema !== null;
  const jsonByInstruction = input.responseFormat?.type === "json" && !useNativeStructuredOutput;

  // No headless system-prompt flag exists; the system text is prepended to the prompt (verified
  // faithful for inference-sized prompts; a config-override mechanism can replace this later).
  const prompt = [
    ...(input.system === undefined ? [] : [input.system]),
    ...(jsonByInstruction
      ? [
          "Respond ONLY with a single valid JSON value — no prose, no markdown fences around anything else.",
        ]
      : []),
    input.prompt,
  ].join("\n\n");

  let schemaPath: string | undefined;
  if (useNativeStructuredOutput) {
    schemaPath = join(scratchDir, "output-schema.json");
    writeFileSync(schemaPath, JSON.stringify(input.responseFormat?.schema), { mode: 0o600 });
  }

  const [executable, ...leadingArgs] = command;
  if (executable === undefined) {
    throw new InferenceEngineError("engine", "Codex engine misconfigured: empty command.");
  }
  const args = [
    ...leadingArgs,
    "exec",
    "--json",
    "--ephemeral",
    "--skip-git-repo-check",
    // The home holds no config but an endpoint's, which the CLI must read.
    ...(input.endpoint === undefined ? ["--ignore-user-config"] : []),
    "--sandbox",
    "read-only",
    "--color",
    "never",
    "-C",
    scratchDir,
    ...(input.model === undefined ? [] : ["-m", input.model]),
    ...(schemaPath === undefined ? [] : ["--output-schema", schemaPath]),
    prompt,
  ];

  try {
    if (input.endpoint !== undefined) {
      writeFileSync(join(input.codexHome, "config.toml"), codexEndpointConfig(input.endpoint), {
        mode: 0o600,
      });
    }
    signal.throwIfAborted();
    return await new Promise<InferenceEngineTurn>((resolve, reject) => {
      const state: ParsedExchange = { text: undefined, usage: undefined, errorDetail: undefined };
      let stderrTail = "";
      let stdoutBuffer = "";
      let settled = false;

      const child = spawn(executable, args, {
        env: buildEnv(input.codexHome),
        cwd: scratchDir,
        // Closed stdin: the CLI treats piped stdin as extra prompt input.
        stdio: ["ignore", "pipe", "pipe"],
      });

      const fail = (error: unknown): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          signal.removeEventListener("abort", abort);
          reject(error);
        }
      };

      // The caller was interrupted (its request went away): the CLI stops now rather than running
      // on, unobserved, until the deadline.
      const abort = (): void => {
        child.kill("SIGKILL");
        fail(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });

      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        fail(
          new InferenceEngineError(
            "timeout",
            `Codex inference timed out after ${timeoutMs / 1_000}s.`,
          ),
        );
      }, timeoutMs);
      timeout.unref?.();

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBuffer += chunk;
        for (;;) {
          const newline = stdoutBuffer.indexOf("\n");
          if (newline === -1) {
            break;
          }
          const line = stdoutBuffer.slice(0, newline).trim();
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          if (line.length > 0) {
            foldEventLine(state, line);
          }
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
      });

      child.on("error", (error) => {
        fail(
          new InferenceEngineError("engine", `Failed to spawn the Codex CLI: ${error.message}`, {
            cause: error,
          }),
        );
      });

      child.on("close", (code) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);

        if (stdoutBuffer.trim().length > 0) {
          foldEventLine(state, stdoutBuffer.trim());
        }

        if (code === 0 && state.text !== undefined) {
          const json = useNativeStructuredOutput
            ? safeParseJson(state.text)
            : jsonByInstruction
              ? extractJson(state.text)
              : undefined;
          resolve({
            sessionId,
            turn: {
              type: "done",
              text: state.text,
              ...(json === undefined ? {} : { json }),
              ...(state.usage === undefined ? {} : { usage: state.usage }),
            },
          });
          return;
        }

        const detail =
          state.errorDetail ??
          (stderrTail.trim().length > 0
            ? stderrTail.trim()
            : `Codex CLI exited with code ${code ?? "unknown"} without producing a result.`);
        const message = input.redact(`Codex inference failed: ${detail}`);
        reject(
          new InferenceEngineError(
            soundsLikeAuthFailure(message) ? "auth-words" : "engine",
            message,
          ),
        );
      });
    });
  } finally {
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {
      // Best-effort: a leaked scratch dir never fails the exchange that owned it.
    }
    if (input.onSessionEnd !== undefined) {
      void input.onSessionEnd().catch((error: unknown) => {
        console.warn("Codex inference onSessionEnd hook failed", { error });
      });
    }
  }
};

/** The CLI already validated against the schema; a parse failure degrades to text-only. */
const safeParseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const toEngineError = (error: unknown, redact: (text: string) => string): InferenceEngineError => {
  if (error instanceof InferenceEngineError) {
    return error;
  }
  const raw = error instanceof Error ? error.message : String(error);
  const message = redact(raw);
  return soundsLikeAuthFailure(message)
    ? new InferenceEngineError("auth-words", message, { cause: error })
    : new InferenceEngineError("engine", message, { cause: error });
};

/**
 * The executable and leading args an exchange spawns. Absent (production), the pinned
 * `@openai/codex` launcher, resolved per exchange; tests run a fixture script.
 */
export const CodexEngineCommand = Context.Reference<readonly string[] | undefined>(
  "@sealant/api/routes/inference/codex-engine/CodexEngineCommand",
  { defaultValue: () => undefined },
);

/** An exchange's deadline; tests shorten it through a `ConfigProvider`. */
export const CodexEngineTimeoutMs: Config.Config<number> = Config.Int(
  "SEALANT_CODEX_ENGINE_TIMEOUT_MS",
).pipe(Config.withDefault(EXCHANGE_TIMEOUT_MS));

const make: Effect.Effect<CodexInferenceEngine["Service"], Config.ConfigError> = Effect.gen(
  function* () {
    const command = yield* CodexEngineCommand;
    const timeoutMs = yield* CodexEngineTimeoutMs;
    return CodexInferenceEngine.of({
      start: (input) =>
        Effect.tryPromise({
          try: (signal) => startExchange(input, command ?? defaultCommand(), timeoutMs, signal),
          catch: (error) => toEngineError(error, input.redact),
        }),
    });
  },
);

export const CodexInferenceEngineLive: Layer.Layer<CodexInferenceEngine, Config.ConfigError> =
  Layer.effect(CodexInferenceEngine, make);
