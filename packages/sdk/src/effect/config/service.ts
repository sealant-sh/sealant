/**
 * Where the control plane is and how to authenticate to it: the one value every SDK service
 * reads. It is infrastructure configuration, so it is its own tag and the composition root picks
 * how it is built: from values (`SealantConfigLayer.layer`), from a `Config`
 * recipe (`SealantConfigLayer.layerConfig`), or from the environment
 * (`SealantConfigLayer.layerFromEnv`).
 *
 * Who a call acts for is not configuration: `ActingOwner` (see `context.ts`) carries it per fiber,
 * and `ownerUserId` here is only the owner a call falls back to when none is set.
 */
import { Context, type Option, type Redacted } from "effect";

/** The owner a call acts for when neither `ActingOwner` nor `ownerUserId` names one. */
export const DEFAULT_OWNER_USER_ID = "usr_local";

/** The registry a workspace image is published to when none is configured. */
export const DEFAULT_REGISTRY_ID = "default";

/** What `SealantConfigLayer.layer` takes. */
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

export class SealantConfig extends Context.Service<SealantConfig, SealantConfigShape>()(
  "@sealant/sdk/effect/config/SealantConfig",
) {}
