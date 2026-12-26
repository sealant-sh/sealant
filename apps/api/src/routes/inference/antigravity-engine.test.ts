/**
 * Antigravity-engine tests against a fake CLI (fake-agy.fixture.mjs) that emits the real
 * `stream-json` events.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import { Effect, Fiber, Schema } from "effect";

import {
  AntigravityInferenceEngine,
  type AntigravityInferenceStartInput,
} from "./antigravity-engine/service.js";
import { antigravityEngineFor } from "./engines.fixture.js";
import { exchangeRedaction } from "./support.js";

const fixturePath = fileURLToPath(new URL("./fake-agy.fixture.mjs", import.meta.url));
type FakeMode =
  | "echo"
  | "auth"
  | "signed-out"
  | "bad-model"
  | "silent"
  | "crash"
  | "hang"
  | "fenced-json"
  | "prose"
  | "structured";

let home: string;

const hostOnly = {
  GEMINI_API_KEY: "FAKEambientkeythatmustnotleak0000",
  SEALANT_CREDENTIALS_KEY: "FAKEhostcipherkey",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/0/bus",
};

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "antigravity-engine-test-")));
  for (const [name, value] of Object.entries(hostOnly)) vi.stubEnv(name, value);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const start = (
  mode: FakeMode,
  input: Partial<AntigravityInferenceStartInput> = {},
  timeoutMs = 30_000,
) =>
  Effect.gen(function* () {
    const engine = yield* AntigravityInferenceEngine;
    return yield* engine.start({
      home,
      redact: exchangeRedaction(["ya29.secret-token-value"]),
      prompt: "name this session",
      ...input,
    });
  }).pipe(
    Effect.provide(
      antigravityEngineFor({
        command: [process.execPath, fixturePath, `--fake-mode=${mode}`],
        timeoutMs,
      }),
    ),
  );

/** Whether a process is still running (signal 0 checks without sending anything). */
const isRunning = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const HookFile = Schema.Record(
  Schema.String,
  Schema.Struct({
    PreToolUse: Schema.Array(
      Schema.Struct({
        matcher: Schema.String,
        hooks: Schema.Array(Schema.Struct({ command: Schema.String })),
      }),
    ),
  }),
);

const Echo = Schema.fromJsonString(
  Schema.Struct({
    argv: Schema.Array(Schema.String),
    message: Schema.String,
    schema: Schema.Unknown,
    cwd: Schema.String,
    home: Schema.String,
    env: Schema.Record(Schema.String, Schema.String),
    settings: Schema.Struct({
      toolPermission: Schema.String,
      permissions: Schema.Struct({ deny: Schema.Array(Schema.String) }),
    }),
    hooks: HookFile,
  }),
);

const echoOf = (input: Partial<AntigravityInferenceStartInput> = {}) =>
  start("echo", input).pipe(
    Effect.map(({ turn }) => {
      if (turn.type !== "done") throw new Error("expected a finished turn");
      return Schema.decodeUnknownSync(Echo)(turn.text);
    }),
  );

// Live: every test runs the engine as a real subprocess.
describe("antigravity engine", () => {
  it.live("answers with the CLI's text and usage, and ends the session once", () =>
    Effect.gen(function* () {
      const onSessionEnd = vi.fn(() => Promise.resolve());

      const result = yield* start("prose", { onSessionEnd });

      expect(result.sessionId.startsWith("inf_")).toBe(true);
      expect(result.turn).toEqual({
        type: "done",
        text: "I would rather not.",
        usage: { inputTokens: 12, outputTokens: 3 },
      });
      expect(onSessionEnd).toHaveBeenCalledOnce();
    }),
  );

  it.live("sends the system text and prompt on stdin, and the model as a flag", () =>
    Effect.gen(function* () {
      // Longer than Linux takes as one argument.
      const prompt = `${"+ a line of a diff\n".repeat(10_000)}What changed?`;

      const echo = yield* echoOf({ model: "gemini-4-carbon-low", system: "Be terse.", prompt });

      expect(echo.message.endsWith(`Be terse.\n\n${prompt}`)).toBe(true);
      expect(echo.argv[echo.argv.indexOf("--model") + 1]).toBe("gemini-4-carbon-low");
    }),
  );

  it.live("runs the CLI in its private home, on the login there and nothing of the host's", () =>
    Effect.gen(function* () {
      const echo = yield* echoOf();

      expect(echo.home).toBe(home);
      expect(echo.cwd.startsWith(`${home}/`)).toBe(true);
      for (const name of Object.keys(hostOnly)) expect(echo.env).not.toHaveProperty(name);
      expect(echo.env).toMatchObject({
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      });
    }),
  );

  it.live("refuses every tool of the CLI's own but the one that returns structured output", () =>
    Effect.gen(function* () {
      const { settings, hooks } = yield* echoOf();

      expect(settings.toolPermission).toBe("strict");
      expect(settings.permissions.deny).toEqual(
        expect.arrayContaining(["command(*)", "read_file(*)", "write_file(*)", "read_url(*)"]),
      );
      const [gate] = Object.values(hooks).flatMap((hook) => hook.PreToolUse);
      if (gate === undefined) throw new Error("no hook gates the tools");
      const gated = new RegExp(`^(?:${gate.matcher})$`);
      for (const tool of ["search_web", "run_command", "invoke_subagent", "generate_image"]) {
        expect(tool).toMatch(gated);
      }
      expect("finish").not.toMatch(gated);
      const answer = spawnSync("sh", ["-c", gate.hooks[0]?.command ?? ""], { encoding: "utf8" });
      expect(JSON.parse(answer.stdout)).toMatchObject({ decision: "deny" });
    }),
  );

  it.live("answers a schema with the CLI's structured output", () =>
    Effect.gen(function* () {
      const schema = { type: "object", properties: { title: { type: "string" } } };

      const echo = yield* echoOf({ responseFormat: { type: "json", schema } });
      const { turn } = yield* start("structured", { responseFormat: { type: "json", schema } });

      expect(echo.schema).toEqual(schema);
      expect(turn).toMatchObject({ text: '{"title":"t"}', json: { title: "t" } });
    }),
  );

  it.live("asks in words for a schema the CLI would refuse, one whose root is no object", () =>
    Effect.gen(function* () {
      const schema = { type: "array", items: { type: "string" } };

      const echo = yield* echoOf({ responseFormat: { type: "json", schema } });

      expect(echo.argv).not.toContain("--json-schema");
      expect(echo.message).toContain(JSON.stringify(schema));
    }),
  );

  it.live("reads JSON out of the text without a schema, and leaves it out when there is none", () =>
    Effect.gen(function* () {
      const fenced = yield* start("fenced-json", { responseFormat: { type: "json" } });
      const prose = yield* start("prose", { responseFormat: { type: "json" } });

      expect(fenced.turn).toMatchObject({ json: { ok: true } });
      expect(prose.turn).toMatchObject({ text: "I would rather not." });
      expect(prose.turn).not.toHaveProperty("json");
    }),
  );

  it.live.each(["auth", "signed-out"] as const)("reads a refused login as one: %s", (mode) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(start(mode));
      expect(error).toMatchObject({ reason: "auth-words" });
    }),
  );

  it.live("fails in the CLI's own words, redacted, and still ends the session", () =>
    Effect.gen(function* () {
      const onSessionEnd = vi.fn(() => Promise.resolve());

      const refused = yield* Effect.flip(start("bad-model", { onSessionEnd }));
      const crashed = yield* Effect.flip(start("crash"));

      expect(refused).toMatchObject({
        reason: "engine",
        message: 'Antigravity inference failed: invalid model selection (--model "[redacted]")',
      });
      expect(onSessionEnd).toHaveBeenCalledOnce();
      expect(crashed).toMatchObject({
        reason: "engine",
        message: "Antigravity inference failed: panic: token [redacted] in flight",
      });
    }),
  );

  it.live("fails a run that ends without an answer", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(start("silent"));
      expect(error).toMatchObject({ reason: "engine" });
    }),
  );

  it.live("fails with a timeout past the deadline", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(start("hang", {}, 300));
      expect(error).toMatchObject({ reason: "timeout" });
    }),
  );

  it.live("kills the CLI as soon as the exchange is interrupted", () =>
    Effect.gen(function* () {
      const pidFile = join(home, "fake-agy.pid");
      const exchange = yield* Effect.forkChild(start("hang", {}, 60_000));
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 }),
      );
      const pid = Number(readFileSync(pidFile, "utf8"));

      yield* Fiber.interrupt(exchange);

      yield* Effect.promise(() =>
        vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5_000 }),
      );
    }),
  );
});
