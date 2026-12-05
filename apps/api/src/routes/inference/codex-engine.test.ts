/**
 * Codex-engine tests against a fake CLI fixture (fake-codex.fixture.mjs) that emits the real
 * `codex exec --json` JSONL shapes. The echo mode reports argv/env back through the agent message,
 * so one exchange asserts the whole spawn contract: flags, sandbox, model passthrough, schema
 * file, CODEX_HOME injection, and ambient-identity stripping.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { EndpointUrl } from "@sealant/api-contracts";
import { codexApiKeyAuthJson } from "@sealant/credentials";
import { Effect, Fiber, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InferenceEngineError, type InferenceEngineTurn } from "./claude-engine/service.js";
import { CodexInferenceEngine, type CodexInferenceStartInput } from "./codex-engine/service.js";
import { codexEngineFor } from "./engines.fixture.js";
import { startFakeOpenAi } from "./fake-openai.fixture.js";
import { exchangeRedaction } from "./support.js";

const fixturePath = fileURLToPath(new URL("./fake-codex.fixture.mjs", import.meta.url));
type FakeMode = "echo" | "fail" | "auth" | "turn-failed" | "hang";

let codexHome: string;

const hostOnly = {
  OPENAI_API_KEY: "sk-proj-FAKEambientkeythatmustnotleak0000",
  OPENAI_BASE_URL: "http://elsewhere.invalid",
  SEALANT_CREDENTIALS_KEY: "FAKEhostcipherkey",
  AWS_ACCESS_KEY_ID: "AKIAFAKEHOSTCLOUDKEY",
};

beforeEach(() => {
  codexHome = mkdtempSync(join(tmpdir(), "codex-engine-test-"));
  Object.assign(process.env, hostOnly);
});

afterEach(() => {
  rmSync(codexHome, { recursive: true, force: true });
  for (const name of Object.keys(hostOnly)) delete process.env[name];
});

const start = (
  mode: FakeMode,
  input: Partial<CodexInferenceStartInput>,
  options?: { readonly timeoutMs?: number },
): Promise<InferenceEngineTurn> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const engine = yield* CodexInferenceEngine;
      return yield* engine.start({
        codexHome,
        redact: (text) => text,
        prompt: "name this session",
        ...input,
      });
    }).pipe(
      Effect.provide(
        codexEngineFor({
          command: [process.execPath, fixturePath, `--fake-mode=${mode}`],
          ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        }),
      ),
    ),
  );

const startExpectingFailure = (
  mode: FakeMode,
  input: Partial<CodexInferenceStartInput>,
  options?: { readonly timeoutMs?: number },
): Promise<InferenceEngineError> =>
  start(mode, input, options).then(
    (turn) => {
      throw new Error(`expected a failure, got turn ${JSON.stringify(turn.turn.type)}`);
    },
    (error: unknown) => {
      // runPromise rejects with the typed failure (possibly wrapped); unwrap via cause chain.
      let current: unknown = error;
      while (current !== undefined && !(current instanceof InferenceEngineError)) {
        current = current instanceof Error ? current.cause : undefined;
      }
      if (current instanceof InferenceEngineError) {
        return current;
      }
      throw error;
    },
  );

/** Waits for the fire-and-forget end-of-session hook to land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("codex engine", () => {
  it("maps a successful exchange to a done turn with text, json, and usage", async () => {
    let sessionEnds = 0;

    const result = await start("echo", {
      model: "lunna",
      system: "You name coding sessions.",
      responseFormat: {
        type: "json",
        schema: { type: "object", properties: { argv: { type: "array" } } },
      },
      onSessionEnd: () => {
        sessionEnds += 1;
        return Promise.resolve();
      },
    });

    expect(result.sessionId.startsWith("inf_")).toBe(true);
    expect(result.turn.type).toBe("done");
    if (result.turn.type !== "done") {
      return;
    }
    expect(result.turn.usage).toEqual({ inputTokens: 12, outputTokens: 3 });

    // The fixture echoes its argv/env: assert the spawn contract in one pass.
    const echoed = Schema.decodeUnknownSync(
      Schema.Struct({
        argv: Schema.Array(Schema.String),
        codexHome: Schema.NullOr(Schema.String),
        home: Schema.NullOr(Schema.String),
        env: Schema.Array(Schema.String),
      }),
    )(result.turn.json);
    expect(echoed.codexHome).toBe(codexHome);
    expect(echoed.home).toBe(codexHome);
    for (const name of Object.keys(hostOnly)) {
      expect(echoed.env).not.toContain(name);
    }
    for (const flag of [
      "exec",
      "--json",
      "--ephemeral",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "--output-schema",
    ]) {
      expect(echoed.argv).toContain(flag);
    }
    expect(echoed.argv).toContain("-m");
    expect(echoed.argv).toContain("lunna");
    expect(echoed.argv[echoed.argv.indexOf("--sandbox") + 1]).toBe("read-only");
    // System text rides the prompt (no headless system flag exists).
    const prompt = echoed.argv[echoed.argv.length - 1] ?? "";
    expect(prompt.startsWith("You name coding sessions.")).toBe(true);
    expect(prompt.endsWith("name this session")).toBe(true);

    // The end-of-session hook fires exactly once, on success too (read-back + cleanup).
    await settle();
    expect(sessionEnds).toBe(1);
  });

  it("fails with reason 'engine' and redacts secrets on a nonzero exit", async () => {
    let sessionEnds = 0;

    const error = await startExpectingFailure("fail", {
      redact: exchangeRedaction(["sk-secret-token-value"]),
      onSessionEnd: () => {
        sessionEnds += 1;
        return Promise.resolve();
      },
    });

    expect(error.reason).toBe("engine");
    expect(error.message).toContain("boom");
    expect(error.message).not.toContain("sk-secret-token-value");
    expect(error.message).toContain("[redacted]");

    // The end-of-session hook fires on failure too.
    await settle();
    expect(sessionEnds).toBe(1);
  });

  it("answers a failed turn with its own words, redacted", async () => {
    const error = await startExpectingFailure("turn-failed", {
      redact: exchangeRedaction(["sk-secret-token-value"]),
    });

    expect(error).toMatchObject({
      reason: "engine",
      message:
        "Codex inference failed: stream disconnected before completion: quota for [redacted]",
    });
  });

  it("classifies a 401-shaped stderr as auth words, with no status", async () => {
    const error = await startExpectingFailure("auth", {});
    expect(error.reason).toBe("auth-words");
  });

  it("kills the subprocess and fails with reason 'timeout' past the deadline", async () => {
    const error = await startExpectingFailure("hang", {}, { timeoutMs: 300 });
    expect(error.reason).toBe("timeout");
  });
});

/** Whether a process is still running (signal 0 checks without sending anything). */
const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("codex engine interruption", () => {
  it("kills the subprocess as soon as the exchange is interrupted", async () => {
    const pidFile = join(codexHome, "fake-codex.pid");
    let sessionEnds = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* CodexInferenceEngine;
        const exchange = yield* Effect.forkChild(
          engine.start({
            codexHome,
            redact: (text) => text,
            prompt: "name this session",
            onSessionEnd: () => {
              sessionEnds += 1;
              return Promise.resolve();
            },
          }),
        );
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 }),
        );
        const pid = Number(readFileSync(pidFile, "utf8"));
        expect(isRunning(pid)).toBe(true);

        yield* Fiber.interrupt(exchange);

        // Well inside the exchange's 60 s deadline: the interrupt, not the timeout, stopped it.
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5_000 }),
        );
      }).pipe(
        Effect.provide(
          codexEngineFor({
            command: [process.execPath, fixturePath, "--fake-mode=hang"],
            timeoutMs: 60_000,
          }),
        ),
      ),
    );
    await settle();
    expect(sessionEnds).toBe(1);
  });
});

describe("codex engine on a key with an endpoint", () => {
  it("sends the key to the endpoint alone, as a bearer token", async () => {
    const gateway = await startFakeOpenAi({ path: "/v1", text: "answered by the gateway" });
    const placeholder = "placeholder-key-for-the-gateway";
    writeFileSync(join(codexHome, "auth.json"), codexApiKeyAuthJson(placeholder), { mode: 0o600 });
    try {
      const turn = await Effect.runPromise(
        Effect.gen(function* () {
          const engine = yield* CodexInferenceEngine;
          return yield* engine.start({
            codexHome,
            endpoint: Schema.decodeSync(EndpointUrl)(gateway.baseUrl),
            redact: exchangeRedaction([placeholder]),
            prompt: "say hello",
          });
        }).pipe(Effect.provide(codexEngineFor({ timeoutMs: 60_000 }))),
      );

      expect(turn.turn).toMatchObject({ type: "done", text: "answered by the gateway" });
      expect(gateway.requests).toContain("POST /v1/responses");
      expect(new Set(gateway.authorizations)).toEqual(new Set([`Bearer ${placeholder}`]));
    } finally {
      await gateway.close();
    }
  }, 90_000);
});
