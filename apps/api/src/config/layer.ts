import { type AppEnv, appEnvConfig } from "@sealant/validators/env";
import { Effect, Layer, Redacted } from "effect";

import { ApiConfigError, ApiEnv, type ApiSettings } from "./service.js";

/** The settings checked as plain text, then each secret wrapped before anything else sees it. */
const redactSecrets = ({
  DATABASE_URL,
  SEALANT_CREDENTIALS_KEY,
  SEALANT_INTERNAL_NODE_BRIDGE_TOKEN,
  SEALANT_SERVICE_KEYS,
  WORKSPACE_SSH_GATEWAY_TOKEN,
  ...rest
}: AppEnv): ApiSettings => ({
  ...rest,
  DATABASE_URL: Redacted.make(DATABASE_URL),
  ...(SEALANT_CREDENTIALS_KEY === undefined
    ? {}
    : { SEALANT_CREDENTIALS_KEY: Redacted.make(SEALANT_CREDENTIALS_KEY) }),
  ...(SEALANT_INTERNAL_NODE_BRIDGE_TOKEN === undefined
    ? {}
    : { SEALANT_INTERNAL_NODE_BRIDGE_TOKEN: Redacted.make(SEALANT_INTERNAL_NODE_BRIDGE_TOKEN) }),
  ...(SEALANT_SERVICE_KEYS === undefined
    ? {}
    : { SEALANT_SERVICE_KEYS: Redacted.make(SEALANT_SERVICE_KEYS) }),
  ...(WORKSPACE_SSH_GATEWAY_TOKEN === undefined
    ? {}
    : { WORKSPACE_SSH_GATEWAY_TOKEN: Redacted.make(WORKSPACE_SSH_GATEWAY_TOKEN) }),
});

/**
 * The settings from the current `ConfigProvider`: the environment in production, a test's own
 * provider in a test. A setting the schema refuses fails the build with {@link ApiConfigError},
 * which names it.
 */
export const make: Effect.Effect<ApiSettings, ApiConfigError> = appEnvConfig.pipe(
  Effect.mapError(
    (error) => new ApiConfigError({ message: `The API's settings were refused: ${error.message}` }),
  ),
  Effect.map(redactSecrets),
);

export const layer: Layer.Layer<ApiEnv, ApiConfigError> = Layer.effect(ApiEnv, make);
