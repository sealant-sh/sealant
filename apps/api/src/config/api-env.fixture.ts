import { ConfigProvider, Layer } from "effect";

import * as ServiceAuthLayer from "../services/service-auth/layer.js";
import type { ServiceAuth } from "../services/service-auth/service.js";
import * as ApiEnvLayer from "./layer.js";
import type { ApiConfigError, ApiEnv } from "./service.js";

/** The API's settings read from `env` alone, as a test gives them: `process.env` is never read. */
export const apiEnvFrom = (
  env: Readonly<Record<string, string>> = {},
): Layer.Layer<ApiEnv, ApiConfigError> =>
  ApiEnvLayer.layer.pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...env } }))),
  );

/**
 * {@link apiEnvFrom} for a test whose settings are valid. A refused one stays a typed build error:
 * the test that builds it fails with it.
 */
export const testApiEnv = (
  env: Readonly<Record<string, string>> = {},
): Layer.Layer<ApiEnv, ApiConfigError> => apiEnvFrom(env);

/** A credential key the settings accept: base64 of 32 bytes. */
export const TEST_CREDENTIALS_KEY = Buffer.alloc(32, 7).toString("base64");

/** The API's settings and how callers authenticate (`ServiceAuth`), from `env` alone. */
export const testApiServices = (
  env: Readonly<Record<string, string>> = {},
): Layer.Layer<ApiEnv | ServiceAuth, ApiConfigError> =>
  ServiceAuthLayer.layer.pipe(Layer.provideMerge(testApiEnv(env)));
