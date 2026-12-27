/**
 * The inference engines for a test: the production layers over a test's driver, command and
 * timings, provided the way the process provides its own (a reference, a `ConfigProvider`).
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { type Config, ConfigProvider, Layer } from "effect";

import * as AntigravityInferenceEngineLayer from "./antigravity-engine/layer.js";
import {
  AntigravityEngineCommand,
  type AntigravityInferenceEngine,
} from "./antigravity-engine/service.js";
import * as InferenceEngineLayer from "./claude-engine/layer.js";
import { type InferenceEngine } from "./claude-engine/service.js";
import * as CodexInferenceEngineLayer from "./codex-engine/layer.js";
import { CodexEngineCommand, type CodexInferenceEngine } from "./codex-engine/service.js";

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
  InferenceEngineLayer.layer.pipe(
    Layer.provide([
      Layer.succeed(InferenceEngineLayer.ClaudeEngineDriver, {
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

export interface CliEngineTestOptions {
  readonly command?: readonly string[];
  readonly timeoutMs?: number;
}

/** The Codex engine over `options`; what is left out keeps its production value. */
export const codexEngineFor = (
  options: CliEngineTestOptions = {},
): Layer.Layer<CodexInferenceEngine, Config.ConfigError> =>
  CodexInferenceEngineLayer.layer.pipe(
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

/** The Antigravity engine over `options`; what is left out keeps its production value. */
export const antigravityEngineFor = (
  options: CliEngineTestOptions = {},
): Layer.Layer<AntigravityInferenceEngine, Config.ConfigError> =>
  AntigravityInferenceEngineLayer.layer.pipe(
    Layer.provide([
      Layer.succeed(AntigravityEngineCommand, options.command),
      ConfigProvider.layer(
        ConfigProvider.fromUnknown(
          options.timeoutMs === undefined
            ? {}
            : { SEALANT_ANTIGRAVITY_ENGINE_TIMEOUT_MS: options.timeoutMs },
        ),
      ),
    ]),
  );
