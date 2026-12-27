import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Config, Effect, Layer, Predicate } from "effect";

import { InferenceEngineError, type InferenceEngineTurn } from "../claude-engine/service.js";
import { runProviderCli, sessionEnd, toEngineError } from "../provider-cli.js";
import { extractJson, providerCliEnv, soundsLikeAuthFailure } from "../support.js";
import {
  codexEndpointConfig,
  CodexEngineCommand,
  CodexInferenceEngine,
  type CodexInferenceStartInput,
} from "./service.js";

/** How long one exchange waits for the CLI to settle before the subprocess is killed. */
const EXCHANGE_TIMEOUT_MS = 5 * 60 * 1_000;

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
  const state: ParsedExchange = { text: undefined, usage: undefined, errorDetail: undefined };
  // No stdin: the CLI treats piped stdin as extra prompt input.
  const { code, stderrTail } = await runProviderCli({
    provider: "Codex",
    executable,
    args,
    env: buildEnv(input.codexHome),
    cwd: scratchDir,
    timeoutMs,
    signal,
    onLine: (line) => foldEventLine(state, line),
  });

  if (code === 0 && state.text !== undefined) {
    const json = useNativeStructuredOutput
      ? safeParseJson(state.text)
      : jsonByInstruction
        ? extractJson(state.text)
        : undefined;
    return {
      sessionId,
      turn: {
        type: "done",
        text: state.text,
        ...(json === undefined ? {} : { json }),
        ...(state.usage === undefined ? {} : { usage: state.usage }),
      },
    };
  }

  const detail =
    state.errorDetail ??
    (stderrTail.length > 0
      ? stderrTail
      : `Codex CLI exited with code ${code ?? "unknown"} without producing a result.`);
  const message = input.redact(`Codex inference failed: ${detail}`);
  throw new InferenceEngineError({
    reason: soundsLikeAuthFailure(message) ? "auth-words" : "engine",
    message,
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

const scratchDir = (redact: (text: string) => string) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(tmpdir(), "sealant-codex-cwd-")),
      catch: (error) => toEngineError(error, redact),
    }),
    // Best-effort: a leaked scratch dir never fails the exchange that owned it.
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }).catch(() => {})),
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
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => sessionEnd("Codex", input.onSessionEnd));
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
