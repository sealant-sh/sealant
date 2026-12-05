/**
 * The inference engines for a test: the production layers over a test's driver, command and
 * timings, provided the way the process provides its own (a reference, a `ConfigProvider`).
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { type Config, ConfigProvider, Layer } from "effect";

import { ClaudeEngineDriver, InferenceEngineLive, type InferenceEngine } from "./claude-engine.js";
import {
  CodexEngineCommand,
  CodexInferenceEngineLive,
  type CodexInferenceEngine,
} from "./codex-engine.js";

export interface ClaudeEngineTestOptions {
  readonly query?: typeof query;
  readonly anthropicBaseUrl?: string;
  readonly turnTimeoutMs?: number;
  readonly sessionIdleTtlMs?: number;
  readonly sweepIntervalMs?: number;
}

/** The Claude engine over `options`; what is left out keeps its production value. */
export const claudeEngineFor = (
  options: ClaudeEngineTestOptions = {},
): Layer.Layer<InferenceEngine, Config.ConfigError> =>
  InferenceEngineLive.pipe(
    Layer.provide([
      Layer.succeed(ClaudeEngineDriver, {
        query: options.query ?? query,
        ...(options.anthropicBaseUrl === undefined
          ? {}
          : { anthropicBaseUrl: options.anthropicBaseUrl }),
      }),
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          ...(options.turnTimeoutMs === undefined
            ? {}
            : { SEALANT_INFERENCE_TURN_TIMEOUT_MS: options.turnTimeoutMs }),
          ...(options.sessionIdleTtlMs === undefined
            ? {}
            : { SEALANT_INFERENCE_SESSION_IDLE_TTL_MS: options.sessionIdleTtlMs }),
          ...(options.sweepIntervalMs === undefined
            ? {}
            : { SEALANT_INFERENCE_SWEEP_INTERVAL_MS: options.sweepIntervalMs }),
        }),
      ),
    ]),
  );

export interface CodexEngineTestOptions {
  readonly command?: readonly string[];
  readonly timeoutMs?: number;
}

/** The Codex engine over `options`; what is left out keeps its production value. */
export const codexEngineFor = (
  options: CodexEngineTestOptions = {},
): Layer.Layer<CodexInferenceEngine, Config.ConfigError> =>
  CodexInferenceEngineLive.pipe(
    Layer.provide([
      Layer.succeed(CodexEngineCommand, options.command),
      ConfigProvider.layer(
        ConfigProvider.fromUnknown(
          options.timeoutMs === undefined
            ? {}
            : { SEALANT_CODEX_ENGINE_TIMEOUT_MS: options.timeoutMs },
        ),
      ),
    ]),
  );
