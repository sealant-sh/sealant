import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Config, Effect, Layer, Predicate } from "effect";

import { InferenceEngineError, type InferenceEngineTurn } from "../claude-engine/service.js";
import { extractJson, providerCliEnv, soundsLikeAuthFailure } from "../support.js";
import {
  codexEndpointConfig,
  CodexEngineCommand,
  CodexInferenceEngine,
  type CodexInferenceStartInput,
} from "./service.js";

/** How long one exchange waits for the CLI to settle before the subprocess is killed. */
const EXCHANGE_TIMEOUT_MS = 5 * 60 * 1_000;

/** Bounded stderr capture — enough to diagnose, never a transcript. */
const STDERR_TAIL_LIMIT = 4_000;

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

/**
 * One exchange in `scratchDir`, an empty cwd the caller owns: the sandboxed shell tool has nothing
 * to read, and the schema file (when native structured output is requested) lives and dies with it.
 */
const runExchange = async (
  input: CodexInferenceStartInput,
  executable: string,
  leadingArgs: readonly string[],
  scratchDir: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<InferenceEngineTurn> => {
  const sessionId = `inf_${randomUUID()}`;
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
    await writeFile(schemaPath, JSON.stringify(input.responseFormat?.schema), { mode: 0o600 });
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

  if (input.endpoint !== undefined) {
    await writeFile(join(input.codexHome, "config.toml"), codexEndpointConfig(input.endpoint), {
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
        new InferenceEngineError({
          reason: "timeout",
          message: `Codex inference timed out after ${timeoutMs / 1_000}s.`,
        }),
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
        new InferenceEngineError({
          reason: "engine",
          message: `Failed to spawn the Codex CLI: ${error.message}`,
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
        new InferenceEngineError({
          reason: soundsLikeAuthFailure(message) ? "auth-words" : "engine",
          message,
        }),
      );
    });
  });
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
    ? new InferenceEngineError({ reason: "auth-words", message, cause: error })
    : new InferenceEngineError({ reason: "engine", message, cause: error });
};

/** An exchange's deadline; tests shorten it through a `ConfigProvider`. */
export const CodexEngineTimeoutMs: Config.Config<number> = Config.Int(
  "SEALANT_CODEX_ENGINE_TIMEOUT_MS",
).pipe(Config.withDefault(EXCHANGE_TIMEOUT_MS));

const make: Effect.Effect<CodexInferenceEngine["Service"], Config.ConfigError> = Effect.gen(
  function* () {
    const command = yield* CodexEngineCommand;
    const timeoutMs = yield* CodexEngineTimeoutMs;
    // The session ends with the exchange, however it ends: the hook, then the scratch dir.
    const sessionEnd = (input: CodexInferenceStartInput): Effect.Effect<void> =>
      input.onSessionEnd === undefined
        ? Effect.void
        : Effect.tryPromise(input.onSessionEnd).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Codex inference onSessionEnd hook failed", error),
            ),
          );
    const scratchDir = (redact: (text: string) => string) =>
      Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(tmpdir(), "sealant-codex-cwd-")),
          catch: (error) => toEngineError(error, redact),
        }),
        // Best-effort: a leaked scratch dir never fails the exchange that owned it.
        (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }).catch(() => {})),
      );
    return CodexInferenceEngine.of({
      start: (input) =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => sessionEnd(input));
          const [executable, ...leadingArgs] = command ?? defaultCommand();
          if (executable === undefined) {
            return yield* new InferenceEngineError({
              reason: "engine",
              message: "Codex engine misconfigured: empty command.",
            });
          }
          const cwd = yield* scratchDir(input.redact);
          return yield* Effect.tryPromise({
            try: (signal) => runExchange(input, executable, leadingArgs, cwd, timeoutMs, signal),
            catch: (error) => toEngineError(error, input.redact),
          });
        }).pipe(Effect.scoped),
    });
  },
);

export const layer: Layer.Layer<CodexInferenceEngine, Config.ConfigError> = Layer.effect(
  CodexInferenceEngine,
  make,
);
