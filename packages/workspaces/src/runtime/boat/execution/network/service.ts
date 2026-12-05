import type { BoatExecutionTarget } from "@sealant/validators";
import { Context, type Effect, type Redacted } from "effect";

import type {
  BoatGuestNetworkInput,
  BoatGuestNetworkReceipt,
  BoatTunnelConnection,
  Failure,
} from "../shared.js";

/** A run's resource network on its guest: its setup, and the tunnel's carrier to it. */
export interface BoatGuestNetworkService {
  /** Authenticated network setup for the admitted epoch only. */
  readonly isolate: (
    target: BoatExecutionTarget,
    input: BoatGuestNetworkInput,
  ) => Effect.Effect<BoatGuestNetworkReceipt, Failure>;
  /**
   * Where sealant's end of the tunnel's WebSocket carrier connects (`/sealant/tunnel` through
   * Boat's hosted HTTPS, with a hosted cookie Boat answers afresh and the control token), from
   * network setup until the launch is held. Read again for every reconnect.
   */
  readonly tunnel: (
    target: BoatExecutionTarget,
  ) => Effect.Effect<Redacted.Redacted<BoatTunnelConnection>, Failure>;
}

/** Never for a run frozen without a resource network. */
export class BoatGuestNetwork extends Context.Service<BoatGuestNetwork, BoatGuestNetworkService>()(
  "@sealant/workspaces/runtime/boat/execution/network/BoatGuestNetwork",
) {}
