import { type AppEnv, appEnvConfig } from "@sealant/validators/env";
import { type Config, Effect, Layer } from "effect";

import { ApiEnv } from "./service.js";

/**
 * The settings from the current `ConfigProvider`: the environment in production, a test's own
 * provider in a test. A setting the schema refuses fails the build with its `Config.ConfigError`.
 */
export const make: Effect.Effect<AppEnv, Config.ConfigError> = Effect.gen(function* () {
  return yield* appEnvConfig;
});

export const layer: Layer.Layer<ApiEnv, Config.ConfigError> = Layer.effect(ApiEnv, make);
