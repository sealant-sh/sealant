/**
 * The ways to build `SealantConfig`: from values, from a `Config` recipe, or from the environment.
 */
import { Config, Effect, Layer, Option } from "effect";

import {
  DEFAULT_OWNER_USER_ID,
  DEFAULT_REGISTRY_ID,
  SealantConfig,
  type SealantConfigOptions,
  type SealantConfigShape,
} from "./service.js";

const resolve = (options: SealantConfigOptions): SealantConfigShape => ({
  baseUrl: options.baseUrl,
  apiKey: Option.fromUndefinedOr(options.apiKey),
  ownerUserId: options.ownerUserId ?? DEFAULT_OWNER_USER_ID,
  registryId: options.registryId ?? DEFAULT_REGISTRY_ID,
});

/** The config from values the caller already has. */
export const layer: (options: SealantConfigOptions) => Layer.Layer<SealantConfig> = (options) =>
  Layer.succeed(SealantConfig, resolve(options));

/** The config read through a `Config` recipe for each option. */
export const layerConfig: (
  config: Config.Wrap<SealantConfigOptions>,
) => Layer.Layer<SealantConfig, Config.ConfigError> = (config) =>
  Layer.effect(SealantConfig, Effect.map(Config.unwrap(config), resolve));

/**
 * The config from the environment: `SEALANT_BASE_URL` (required), `SEALANT_API_KEY`,
 * `SEALANT_OWNER_USER_ID` and `SEALANT_REGISTRY_ID`, all optional.
 */
export const layerFromEnv: Layer.Layer<SealantConfig, Config.ConfigError> = layerConfig({
  baseUrl: Config.String("SEALANT_BASE_URL"),
  apiKey: Config.Redacted("SEALANT_API_KEY").pipe(Config.option, Config.map(Option.getOrUndefined)),
  ownerUserId: Config.String("SEALANT_OWNER_USER_ID").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  registryId: Config.String("SEALANT_REGISTRY_ID").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
});
