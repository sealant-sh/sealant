import { Context, Effect, Redacted } from "effect";

import type { BoatTunnelConnection } from "../execution/shared.js";

/** What one run's carrier connects: the agent (fresh material per connect) and the gateway. */
export interface BoatTunnelCarrierInput<E = never> {
  readonly runId: string;
  /**
   * Read again for every (re)connect, so each one carries Boat's hosted cookie as it stands. A
   * read that fails is a failed attempt: the carrier logs it and tries again.
   */
  readonly connection: Effect.Effect<Redacted.Redacted<BoatTunnelConnection>, E>;
  /** The gateway's published WireGuard port, as this worker reaches it. */
  readonly gateway: { readonly host: string; readonly port: number };
}

export class BoatTunnelCarrier extends Context.Service<
  BoatTunnelCarrier,
  {
    /** Keep a carrier open for the run; a no-op while one is. Never fails: it reconnects itself. */
    readonly ensure: <E>(input: BoatTunnelCarrierInput<E>) => Effect.Effect<void>;
    /** Close the run's carrier, if any: the run is held or gone. */
    readonly release: (runId: string) => Effect.Effect<void>;
    /** Whether the run's carrier is connected to the agent now. */
    readonly attached: (runId: string) => Effect.Effect<boolean>;
    /**
     * Completes once the run's carrier has made its first attempt to connect, attached or not: at
     * once for a run with no carrier, or one that already tried (one holding off included). A
     * caller that opens many carriers waits on it to bound how many upgrades are in flight.
     */
    readonly settled: (runId: string) => Effect.Effect<void>;
  }
>()("@sealant/workspaces/runtime/boat/tunnel-carrier/BoatTunnelCarrier") {}

export interface BoatTunnelCarrierOptions {
  readonly reconnectMinMs: number;
  readonly reconnectMaxMs: number;
  readonly pingIntervalMs: number;
  /**
   * Refusals in a row that say the run is gone (401, 403, 404, 409, 410), after which the carrier
   * stops until the next `ensure`. A transient one (a 5xx, a reset) is retried without limit.
   */
  readonly goneAttempts: number;
  /**
   * How long a carrier the agent replaced with a newer one (1012) waits before it tries again. It
   * stays registered meanwhile, so `ensure` does not restart it: two workers that each think they
   * own a run do not keep displacing each other, and one that does own it gets it back.
   */
  readonly replacedHoldOffMs: number;
}
