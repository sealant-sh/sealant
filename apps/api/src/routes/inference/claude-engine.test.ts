import { existsSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import { EndpointUrl } from "@sealant/api-contracts";
import { provisionClaudeKeyDir, removeClaudeConfigDir } from "@sealant/credentials";
import { Context, Effect, Exit, Layer, Schema, Scope } from "effect";

import { InferenceEngine, type InferenceStartInput } from "./claude-engine/service.js";
import { claudeEngineFor, type ClaudeEngineTestOptions } from "./engines.fixture.js";
import { openExchange } from "./exchange.js";
import { startFakeAnthropic, type FakeAnthropic } from "./fake-anthropic.fixture.js";

const apiKey = "sk-ant-api03-FAKEenginekeyforthetests00000000000a1b2";
const ambientKey = "sk-ant-api03-FAKEambientkeythatmustnotbeused0000zzzz";

let fake: FakeAnthropic;
const configDirs: string[] = [];

beforeEach(async () => {
  fake = await startFakeAnthropic();
  process.env["ANTHROPIC_API_KEY"] = ambientKey;
});

afterEach(async () => {
  await expect
    .poll(() => configDirs.filter((dir) => existsSync(dir)), { timeout: 10_000 })
    .toEqual([]);
  await fake.close();
});

const keyStart = (
  key: { readonly apiKey: string; readonly baseUrl?: EndpointUrl } = { apiKey },
): InferenceStartInput & { readonly configDir: string } => {
  const provisioned = provisionClaudeKeyDir({ apiKey: key.apiKey });
  configDirs.push(provisioned.configDir);
  return {
    configDir: provisioned.configDir,
    exchange: openExchange({
      ownerUserId: "usr_1",
      receipt: { accountId: "cacc_key", revision: 1, login: "api-key" },
      login: { shape: "claude-key", ...key },
    }),
    auth: {
      kind: "api-key",
      configDir: provisioned.configDir,
      keyPath: provisioned.keyPath,
      ...(key.baseUrl === undefined ? {} : { baseUrl: key.baseUrl }),
    },
    onSessionEnd: () => Promise.resolve(removeClaudeConfigDir(provisioned.configDir)),
    prompt: "hello",
    tools: [],
  };
};

const start = (input: InferenceStartInput, options?: ClaudeEngineTestOptions) =>
  Effect.flatMap(InferenceEngine, (engine) => engine.start(input)).pipe(
    Effect.provide(claudeEngineFor({ anthropicBaseUrl: fake.baseUrl, ...options })),
  );

const searchTool = { name: "search", inputSchema: { type: "object" } };

/** Builds the engine into a scope the test closes itself. */
const buildEngine = (options: ClaudeEngineTestOptions) =>
  Effect.runSync(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(
        claudeEngineFor({ anthropicBaseUrl: fake.baseUrl, ...options }),
        scope,
      );
      return { scope, engine: Context.get(context, InferenceEngine) };
    }),
  );

const refusingQuery: NonNullable<ClaudeEngineTestOptions["query"]> = () => {
  throw new Error("the SDK refused its options");
};

describe("claude engine on an API key", () => {
  it.effect(
    "sends the key from its helper, never an ambient environment key",
    () =>
      Effect.gen(function* () {
        fake.reply({ type: "text", text: "answered on a key" });

        const turn = yield* start(keyStart());

        expect(turn.turn).toMatchObject({ type: "done", text: "answered on a key" });
        expect(fake.apiKeys.length).toBeGreaterThan(0);
        expect(new Set(fake.apiKeys)).toEqual(new Set([apiKey]));
      }),
    60_000,
  );
});

describe("claude engine on a key with an endpoint", () => {
  it.effect(
    "sends the key to the endpoint alone, over the engine's own base URL",
    () =>
      Effect.gen(function* () {
        const gateway = yield* Effect.promise(() => startFakeAnthropic({ path: "/anthropic" }));
        yield* Effect.gen(function* () {
          gateway.reply({ type: "text", text: "answered by the gateway" });
          const placeholder = "placeholder-key-for-the-gateway";

          const turn = yield* start(
            keyStart({
              apiKey: placeholder,
              baseUrl: Schema.decodeSync(EndpointUrl)(gateway.baseUrl),
            }),
          );

          expect(turn.turn).toMatchObject({ type: "done", text: "answered by the gateway" });
          expect(gateway.apiKeys.length).toBeGreaterThan(0);
          expect(new Set(gateway.apiKeys)).toEqual(new Set([placeholder]));
          expect(fake.apiKeys).toEqual([]);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Effect.promise(() => gateway.close());
            }),
          ),
        );
      }),
    60_000,
  );
});

describe("claude engine cleanup", () => {
  it.effect(
    "removes the key dir when the exchange answers",
    () =>
      Effect.gen(function* () {
        const input = keyStart();
        yield* start(input);
        yield* Effect.promise(() =>
          expect.poll(() => existsSync(input.configDir), { timeout: 10_000 }).toBe(false),
        );
      }),
    60_000,
  );

  it.effect(
    "removes the key dir when the exchange fails",
    () =>
      Effect.gen(function* () {
        fake.reply({ type: "status", status: 400, errorType: "invalid_request_error" });
        const input = keyStart();
        expect(yield* Effect.flip(start(input))).toMatchObject({ reason: "engine" });
        yield* Effect.promise(() =>
          expect.poll(() => existsSync(input.configDir), { timeout: 10_000 }).toBe(false),
        );
      }),
    60_000,
  );

  it.effect(
    "removes the key dir when a turn times out",
    () =>
      Effect.gen(function* () {
        fake.reply({ type: "hang" });
        const input = keyStart();
        expect(yield* Effect.flip(start(input, { turnTimeoutMs: 2_000 }))).toMatchObject({
          reason: "timeout",
        });
        yield* Effect.promise(() =>
          expect.poll(() => existsSync(input.configDir), { timeout: 10_000 }).toBe(false),
        );
      }),
    60_000,
  );

  it.effect(
    "releases the key dir and the exchange when a parked exchange expires idle",
    () =>
      Effect.gen(function* () {
        fake.reply({ type: "toolUse", name: "mcp__caller__search", input: { q: "x" } });
        const input = { ...keyStart(), tools: [searchTool] };
        const { scope, engine } = buildEngine({ sessionIdleTtlMs: 3_000, sweepIntervalMs: 100 });
        yield* Effect.gen(function* () {
          const turn = yield* engine.start(input);
          const held = engine.exchange(turn.sessionId);

          expect(turn.turn).toMatchObject({ type: "toolCalls", calls: [{ name: "search" }] });
          expect(held).toBe(input.exchange);
          yield* Effect.promise(() =>
            expect.poll(() => existsSync(input.configDir), { timeout: 10_000 }).toBe(false),
          );
          expect(engine.exchange(turn.sessionId)).toBeUndefined();
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Scope.close(scope, Exit.void);
            }),
          ),
        );
      }),
    60_000,
  );

  it.effect(
    "ends the exchanges it holds and stops its sweeper when its scope closes",
    () =>
      Effect.gen(function* () {
        const idleTtlMs = 5_000;
        const { scope, engine } = buildEngine({ sessionIdleTtlMs: idleTtlMs, sweepIntervalMs: 50 });

        fake.reply({ type: "toolUse", name: "mcp__caller__search", input: { q: "x" } });
        const parked = { ...keyStart(), tools: [searchTool] };
        const first = yield* engine.start(parked);
        expect(engine.exchange(first.sessionId)).toBe(parked.exchange);

        yield* Scope.close(scope, Exit.void);

        // The open exchange ended with the scope: its CLI closed and its key dir removed.
        expect(engine.exchange(first.sessionId)).toBeUndefined();
        yield* Effect.promise(() =>
          expect.poll(() => existsSync(parked.configDir), { timeout: 10_000 }).toBe(false),
        );

        // Nothing sweeps any more: an exchange left idle past the TTL is still held.
        fake.reply({ type: "toolUse", name: "mcp__caller__search", input: { q: "y" } });
        const idle = { ...keyStart(), tools: [searchTool] };
        const second = yield* engine.start(idle);
        if (second.turn.type !== "toolCalls") {
          throw new Error(`expected tool calls, got ${second.turn.type}`);
        }
        yield* Effect.promise(
          () => new Promise((resolve) => setTimeout(resolve, idleTtlMs + 1_000)),
        );
        expect(engine.exchange(second.sessionId)).toBe(idle.exchange);

        // Finish it so its key dir goes too.
        fake.reply({ type: "text", text: "done" });
        const done = yield* engine.continueSession({
          sessionId: second.sessionId,
          toolResults: second.turn.calls.map((call) => ({
            toolCallId: call.toolCallId,
            content: "result",
          })),
        });
        expect(done.turn).toMatchObject({ type: "done" });
      }),
    60_000,
  );

  it.effect("removes the key dir when the exchange cannot be started", () =>
    Effect.gen(function* () {
      const input = keyStart();
      expect(yield* Effect.flip(start(input, { query: refusingQuery }))).toMatchObject({
        reason: "engine",
      });
      yield* Effect.promise(() =>
        expect.poll(() => existsSync(input.configDir), { timeout: 10_000 }).toBe(false),
      );
    }),
  );
});

describe("claude engine environment", () => {
  const hostOnly = {
    CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_USE_VERTEX: "1",
    CLAUDE_CODE_USE_FOUNDRY: "1",
    ANTHROPIC_CUSTOM_HEADERS: "x-leak: 1",
    AWS_ACCESS_KEY_ID: "AKIAFAKEHOSTCLOUDKEY",
    SEALANT_CREDENTIALS_KEY: "FAKEhostcipherkey",
    SEALANT_DATABASE_URL: "postgres://FAKE@host/db",
  };

  afterEach(() => {
    for (const name of Object.keys(hostOnly)) delete process.env[name];
    delete process.env["HTTPS_PROXY"];
  });

  it.effect("hands the CLI its own login and the host's path, locale and proxy, nothing else", () =>
    Effect.gen(function* () {
      Object.assign(process.env, hostOnly, {
        ANTHROPIC_BASE_URL: "http://elsewhere.invalid",
        HTTPS_PROXY: "http://proxy.invalid:3128",
      });
      let env: Record<string, string | undefined> | undefined;
      const capturing: NonNullable<ClaudeEngineTestOptions["query"]> = (params) => {
        env = params.options?.env;
        throw new Error("captured");
      };
      const input = keyStart();

      expect(
        yield* Effect.flip(
          start(input, { query: capturing, anthropicBaseUrl: "http://fake.invalid" }),
        ),
      ).toMatchObject({ reason: "engine" });

      expect(env).toMatchObject({
        HOME: input.configDir,
        CLAUDE_CONFIG_DIR: input.configDir,
        ANTHROPIC_BASE_URL: "http://fake.invalid",
        HTTPS_PROXY: "http://proxy.invalid:3128",
        PATH: process.env["PATH"],
      });
      for (const name of [...Object.keys(hostOnly), "ANTHROPIC_API_KEY"]) {
        expect(env).not.toHaveProperty(name);
      }
    }),
  );

  it.effect(
    "passes an explicit resolved Claude CLI binary path and never calls process.report.getReport()",
    () =>
      Effect.gen(function* () {
        const getReportSpy = vi.spyOn(process.report, "getReport").mockImplementation(() => {
          throw new Error("process.report.getReport must never run on an inference request");
        });
        yield* Effect.gen(function* () {
          let capturedPath: string | undefined;
          const capturing: NonNullable<ClaudeEngineTestOptions["query"]> = (params) => {
            capturedPath = params.options?.pathToClaudeCodeExecutable;
            throw new Error("captured");
          };
          expect(
            yield* Effect.flip(
              start(keyStart(), { query: capturing, anthropicBaseUrl: "http://fake.invalid" }),
            ),
          ).toMatchObject({ reason: "engine" });

          expect(capturedPath).toBeTypeOf("string");
          expect(capturedPath !== undefined && existsSync(capturedPath)).toBe(true);

          // Run against the real @anthropic-ai/claude-agent-sdk query() with getReport() poisoned:
          // confirms the SDK skips its internal musl/glibc getReport() probe when the path is provided.
          fake.reply({ type: "text", text: "answered without getReport" });
          const turn = yield* start(keyStart());
          expect(turn.turn).toMatchObject({ type: "done", text: "answered without getReport" });
          expect(getReportSpy).not.toHaveBeenCalled();
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              getReportSpy.mockRestore();
            }),
          ),
        );
      }),
    60_000,
  );
});
