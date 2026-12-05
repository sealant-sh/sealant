import type { BoatExecutionTarget, BoatRunIsolation } from "@sealant/validators";
import { Context, type Effect, type Redacted } from "effect";

import type { BoatLaunchMaterial, BoatReadyReceipt, Failure } from "../shared.js";

/**
 * One frozen admission of a run: its material sealed once, its isolation frozen, the launch pushed
 * once, its readiness observed, and the fence that ends it. Running acknowledges an accepted
 * launch, not daemon readiness.
 */
export interface BoatGuestLaunchService {
  /** The material is sealed on first call. Later calls keep the original sealed envelope. */
  readonly stage: (
    id: string,
    material: Redacted.Redacted<BoatLaunchMaterial>,
  ) => Effect.Effect<void, Failure>;
  /**
   * Freezes what a launch was isolated under: the receipts its network was prepared under, or the
   * fact that it has no resource network (`{ resources: "none" }`), after which the network's
   * `isolate` and `tunnel` refuse the run for good. The run's row is the only reader.
   */
  readonly recordIsolation: (
    target: BoatExecutionTarget,
    receipts: BoatRunIsolation,
  ) => Effect.Effect<void, Failure>;
  /** Pushes the sealed launch to the agent once. A lost reply adopts the agent's durable launch record. */
  readonly launch: (id: string) => Effect.Effect<"running", Failure>;
  /**
   * Fresh observation only: agent health, the tunnel's handshake and DNS, then daemon health. A
   * run without resources has no tunnel to observe: agent health, then daemon health.
   */
  readonly readiness: (target: BoatExecutionTarget) => Effect.Effect<BoatReadyReceipt, Failure>;
  /** Irreversibly prevents new worker starts, issued or running, without disturbing FINAL's daemon. */
  readonly hold: (target: BoatExecutionTarget) => Effect.Effect<void, Failure>;
}

/** Ordinary runtime registration does not provide this service until all activation gates pass. */
export class BoatGuestLaunch extends Context.Service<BoatGuestLaunch, BoatGuestLaunchService>()(
  "@sealant/workspaces/runtime/boat/execution/launch/BoatGuestLaunch",
) {}
