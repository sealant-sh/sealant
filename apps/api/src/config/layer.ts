import { type AppEnv, appEnvConfig } from "@sealant/validators/env";
import { Effect, Layer } from "effect";

import { ApiConfigError, ApiEnv } from "./service.js";

/**
 * The settings from the current `ConfigProvider`: the environment in production, a test's own
 * provider in a test. A setting the schema refuses fails the build with {@link ApiConfigError},
 * which names it.
 */
export const make: Effect.Effect<AppEnv, ApiConfigError> = appEnvConfig.pipe(
  Effect.mapError(
    (error) => new ApiConfigError({ message: `The API's settings were refused: ${error.message}` }),
  ),
);

export const layer: Layer.Layer<ApiEnv, ApiConfigError> = Layer.effect(ApiEnv, make);
