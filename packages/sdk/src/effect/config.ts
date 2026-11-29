/**
 * Where the control plane is and how to authenticate to it: the one value every SDK service
 * reads. It is infrastructure configuration, so it is its own tag and the composition root picks
 * how it is built: from values (`SealantConfig.layer`), from a `Config` recipe
 * (`SealantConfig.layerConfig`), or from the environment (`SealantConfig.layerFromEnv`).
 *
 * Who a call acts for is not configuration: `ActingOwner` (see `context.ts`) carries it per fiber,
 * and `ownerUserId` here is only the owner a call falls back to when none is set.
 */
import { Config, Context, Effect, Layer, Option, type Redacted } from "effect";

/** The owner a call acts for when neither `ActingOwner` nor `ownerUserId` names one. */
export const DEFAULT_OWNER_USER_ID = "usr_local";

/** The registry a workspace image is published to when none is configured. */
export const DEFAULT_REGISTRY_ID = "default";

/** What `SealantConfig.layer` takes. */
export interface SealantConfigOptions {
  /** The control plane's base URL, e.g. `https://sealant.example.com`. */
  readonly baseUrl: string;
  /**
   * A service key, which may act for any owner, or a scoped access token (session surface only).
   * Absent for a local control plane with no auth.
   */
  readonly apiKey?: Redacted.Redacted | undefined;
  /** The owner a call acts for when `ActingOwner` is unset. Default `usr_local`. */
  readonly ownerUserId?: string | undefined;
  /** The registry a workspace image is published to. Default `default`. */
  readonly registryId?: string | undefined;
}

export interface SealantConfigShape {
  readonly baseUrl: string;
  readonly apiKey: Option.Option<Redacted.Redacted>;
  readonly ownerUserId: string;
  readonly registryId: string;
}

const resolve = (options: SealantConfigOptions): SealantConfigShape => ({
  baseUrl: options.baseUrl,
  apiKey: Option.fromUndefinedOr(options.apiKey),
  ownerUserId: options.ownerUserId ?? DEFAULT_OWNER_USER_ID,
  registryId: options.registryId ?? DEFAULT_REGISTRY_ID,
});

export class SealantConfig extends Context.Service<SealantConfig, SealantConfigShape>()(
  "@sealant/sdk/SealantConfig",
) {
  /** The config from values the caller already has. */
  static readonly layer = (options: SealantConfigOptions): Layer.Layer<SealantConfig> =>
    Layer.succeed(SealantConfig, resolve(options));

  /** The config read through a `Config` recipe for each option. */
  static readonly layerConfig = (
    config: Config.Wrap<SealantConfigOptions>,
  ): Layer.Layer<SealantConfig, Config.ConfigError> =>
    Layer.effect(SealantConfig, Effect.map(Config.unwrap(config), resolve));

  /**
   * The config from the environment: `SEALANT_BASE_URL` (required), `SEALANT_API_KEY`,
   * `SEALANT_OWNER_USER_ID` and `SEALANT_REGISTRY_ID`, all optional.
   */
  static readonly layerFromEnv: Layer.Layer<SealantConfig, Config.ConfigError> =
    SealantConfig.layerConfig({
      baseUrl: Config.String("SEALANT_BASE_URL"),
      apiKey: Config.Redacted("SEALANT_API_KEY").pipe(
        Config.option,
        Config.map(Option.getOrUndefined),
      ),
      ownerUserId: Config.String("SEALANT_OWNER_USER_ID").pipe(
        Config.option,
        Config.map(Option.getOrUndefined),
      ),
      registryId: Config.String("SEALANT_REGISTRY_ID").pipe(
        Config.option,
        Config.map(Option.getOrUndefined),
      ),
    });
}
