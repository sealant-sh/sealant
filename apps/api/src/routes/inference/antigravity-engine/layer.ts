import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Config, Effect, Layer, Predicate } from "effect";

import { InferenceEngineError, type InferenceEngineTurn } from "../claude-engine/service.js";
import { runProviderCli, sessionEnd, toEngineError } from "../provider-cli.js";
import { extractJson, providerCliEnv, soundsLikeAuthFailure } from "../support.js";
import {
  AntigravityEngineCommand,
  AntigravityInferenceEngine,
  type AntigravityInferenceStartInput,
} from "./service.js";

/** How long one exchange waits for the CLI to settle before the subprocess is killed. */
const EXCHANGE_TIMEOUT_MS = 5 * 60 * 1_000;

/**
 * The CLI's own tools, all refused. A prompt carries text nobody vetted (a diff, a chat thread),
 * and left to its defaults a one-shot `agy` runs shell commands and reads files as the API's own
 * user, outside its sandbox, when the prompt asks it to. A deny rule outranks every mode and allow
 * rule; `strict` refuses what no rule names, because a one-shot run has nobody to ask.
 */
const LOCKED_SETTINGS = {
  toolPermission: "strict",
  permissions: {
    deny: [
      "read_file(*)",
      "write_file(*)",
      "command(*)",
      "read_url(*)",
      "execute_url(*)",
      "download_url(*)",
      "mcp(*)",
    ],
  },
};

/**
 * Refuses the tools no permission rule covers: web search, subagents, image generation and any a
 * later CLI adds. The matcher is every name that does not start with `fi`, since matchers have no
 * negation: `finish` must run, as it is how the CLI hands back structured output, and
 * `find_by_name` is a file read the rules above deny.
 */
const LOCKED_HOOKS = {
  "sealant-no-tools": {
    PreToolUse: [
      {
        matcher: "([^f]|f[^i]).*",
        hooks: [
          {
            type: "command",
            command: `echo '{"decision":"deny","reason":"Tools are off. Answer from the message alone."}'`,
          },
        ],
      },
    ],
  },
};

/** Without it a model tries tools first, and each refusal costs a round trip. */
const NO_TOOLS_PREFACE = "Tools are off in this session. Answer from this message alone.";

/** How `agy` words a login that was refused, or that it could not use at all. */
const AUTH_REFUSED_PATTERN =
  /invalid authentication credentials|authentication (?:required|failed)|please sign in|invalid_grant/i;

const buildEnv = (home: string) =>
  providerCliEnv({
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    // A login in the host's keyring outranks the token file, so on a machine with a desktop
    // session the exchange would run on whoever is signed in there.
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
    // The image pins the CLI; otherwise every run starts a background updater.
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  });

interface CliResult {
  readonly status: unknown;
  readonly response: string;
  readonly error: string | undefined;
  readonly structuredOutput: unknown;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number } | undefined;
}

/** The turn's `result` event, or undefined for any other line. */
const parseResultLine = (line: string): CliResult | undefined => {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!Predicate.isObject(event) || event.event !== "result" || !Predicate.isObject(event.result)) {
    return undefined;
  }
  const { status, response, error, structured_output: structuredOutput, usage } = event.result;
  // `input_tokens` includes cached input and `output_tokens` includes thinking.
  const inputTokens = Predicate.isObject(usage) ? usage.input_tokens : undefined;
  const outputTokens = Predicate.isObject(usage) ? usage.output_tokens : undefined;
  return {
    status,
    // The CLI ends every response with a newline of its own.
    response: typeof response === "string" ? response.replace(/\n$/, "") : "",
    error: typeof error === "string" && error.length > 0 ? error : undefined,
    structuredOutput,
    usage:
      typeof inputTokens === "number" && typeof outputTokens === "number"
        ? { inputTokens, outputTokens }
        : undefined,
  };
};

const writePrivateJson = async (dir: string, name: string, value: unknown): Promise<string> => {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  return path;
};

const runExchange = async (
  input: AntigravityInferenceStartInput,
  executable: string,
  leadingArgs: readonly string[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<InferenceEngineTurn> => {
  const { home, responseFormat } = input;
  const schema = responseFormat?.schema;
  // The CLI enforces a schema only when its root is an object; any other is asked for in words.
  const enforced = Predicate.isObject(schema) && schema.type === "object" ? schema : undefined;

  await writePrivateJson(join(home, ".gemini/antigravity-cli"), "settings.json", LOCKED_SETTINGS);
  await writePrivateJson(join(home, ".gemini/config"), "hooks.json", LOCKED_HOOKS);
  const schemaPath =
    enforced === undefined
      ? undefined
      : await writePrivateJson(home, "output-schema.json", enforced);
  // An empty workspace: the CLI treats its cwd as the project it is asked about.
  const cwd = join(home, "workspace");
  await mkdir(cwd, { recursive: true, mode: 0o700 });

  // The CLI has no system-prompt flag, so the system text leads the message.
  const content = [
    NO_TOOLS_PREFACE,
    ...(input.system === undefined ? [] : [input.system]),
    ...(responseFormat === undefined || enforced !== undefined
      ? []
      : [
          "Respond ONLY with a single valid JSON value: no prose and no markdown fences.",
          ...(schema === undefined ? [] : [`It must match this schema: ${JSON.stringify(schema)}`]),
        ]),
    input.prompt,
  ].join("\n\n");

  let result: CliResult | undefined;
  const { code, stderrTail } = await runProviderCli({
    provider: "Antigravity",
    executable,
    args: [
      ...leadingArgs,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      ...(input.model === undefined ? [] : ["--model", input.model]),
      ...(schemaPath === undefined ? [] : ["--json-schema", schemaPath]),
    ],
    env: buildEnv(home),
    cwd,
    // On stdin, not argv: Linux refuses a single argument over 128 KiB, which a diff can exceed.
    stdin: `${JSON.stringify({ event: "user", message: { content } })}\n`,
    timeoutMs,
    signal,
    onLine: (line) => {
      result = parseResultLine(line) ?? result;
    },
  });

  if (code === 0 && result?.status === "SUCCESS" && result.response.trim().length > 0) {
    // With a schema the response may carry prose before the value, so the value is the answer.
    const structured = enforced === undefined ? undefined : result.structuredOutput;
    const json =
      responseFormat === undefined ? undefined : (structured ?? extractJson(result.response));
    return {
      sessionId: `inf_${randomUUID()}`,
      turn: {
        type: "done",
        text: structured === undefined ? result.response : JSON.stringify(structured),
        ...(json === undefined ? {} : { json }),
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      },
    };
  }

  const detail =
    result?.error ??
    (stderrTail.length > 0
      ? stderrTail
      : `the CLI exited with code ${code ?? "unknown"} without an answer.`);
  const message = input.redact(`Antigravity inference failed: ${detail}`);
  throw new InferenceEngineError({
    reason:
      AUTH_REFUSED_PATTERN.test(message) || soundsLikeAuthFailure(message)
        ? "auth-words"
        : "engine",
    message,
  });
};

/** An exchange's deadline; tests shorten it through a `ConfigProvider`. */
export const AntigravityEngineTimeoutMs: Config.Config<number> = Config.Int(
  "SEALANT_ANTIGRAVITY_ENGINE_TIMEOUT_MS",
).pipe(Config.withDefault(EXCHANGE_TIMEOUT_MS));

const make: Effect.Effect<AntigravityInferenceEngine["Service"], Config.ConfigError> = Effect.gen(
  function* () {
    const command = yield* AntigravityEngineCommand;
    const timeoutMs = yield* AntigravityEngineTimeoutMs;
    return AntigravityInferenceEngine.of({
      start: (input) =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => sessionEnd("Antigravity", input.onSessionEnd));
          const [executable = "agy", ...leadingArgs] = command ?? [];
          return yield* Effect.tryPromise({
            try: (signal) => runExchange(input, executable, leadingArgs, timeoutMs, signal),
            catch: (error) => toEngineError(error, input.redact),
          });
        }).pipe(Effect.scoped),
    });
  },
);

export const layer: Layer.Layer<AntigravityInferenceEngine, Config.ConfigError> = Layer.effect(
  AntigravityInferenceEngine,
  make,
);
