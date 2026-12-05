import { Context, type Duration } from "effect";

import { type BoatClientFactory } from "../accounts.js";
import type { BoatSecret } from "../config.js";

/**
 * The API's Boat control over every account of the install, for a process root that holds its
 * database and cipher as services. A connection to a run is opened with the key of the account
 * the run was created under. Each account's control is built on the first connection to one of
 * its runs, in a scope of its own that the map owns, kept while connections use it and for
 * {@link ACCOUNT_IDLE_TTL} after, and released with this layer at the latest. An account nothing
 * is known of yet (an unknown id, a store that failed) is asked again next time.
 *
 * `defaultAccount` is the env key, where the install has one (its client names the install's
 * wallet, `installBoatApi`), and the deployment its env names; without one, the install's stored
 * name, the worker's too. An install with no env key still opens its stored accounts' runs.
 */
export interface BoatRunControlSettingsShape {
  readonly defaultAccount?: {
    readonly deploymentId: string | undefined;
    readonly credential: BoatSecret;
  };
  readonly clientFor?: BoatClientFactory;
  /** How long an account's control is kept after its last connection; 30 minutes unless set. */
  readonly idleTimeToLive?: Duration.Input;
}

/** The install's env account for {@link layer}, provided by the process root that read its env. */
export class BoatRunControlSettings extends Context.Service<
  BoatRunControlSettings,
  BoatRunControlSettingsShape
>()("@sealant/workspaces/runtime/boat/account-control/BoatRunControlSettings") {}
