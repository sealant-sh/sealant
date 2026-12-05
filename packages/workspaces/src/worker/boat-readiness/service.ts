import type { BoatExecutionTarget } from "@sealant/validators";
import { Context, Effect, Redacted, Schema } from "effect";

import {
  type BoatLaunchMaterial,
  type BoatReadyReceipt,
} from "../../runtime/boat/execution/shared.js";
import {
  boatLaunchSummary,
  type BoatLaunchDiagnostic,
  BoatLaunchDiagnosticField,
} from "../../runtime/boat/launch-diagnostics.js";

/** Refusal leaves the original launch and reservations in custody. No output or secrets escape. */
export class BoatReadinessError extends Schema.TaggedError<BoatReadinessError>()(
  "BoatReadinessError",
  {
    code: Schema.Literals(["held", "unavailable"]),
    diagnostic: Schema.optional(BoatLaunchDiagnosticField),
  },
) {
  override get message(): string {
    return `Boat readiness: ${this.code}${boatLaunchSummary(this.diagnostic)}`;
  }
}

/** Explicit launch and fresh observation. Neither method publishes readiness or enables runtime registration. */
export interface BoatReadinessService {
  /**
   * Seals the launch once, prepares the tunnel, pushes the launch to the agent and observes health.
   * A run launched without resources skips the tunnel: nothing is created on the gateway host and
   * the guest is told nothing about a network.
   */
  readonly launch: (
    target: BoatExecutionTarget,
    material: Redacted.Redacted<BoatLaunchMaterial>,
  ) => Effect.Effect<BoatReadyReceipt, BoatReadinessError>;
  /** Read-only with respect to execution. A previous successful observation never authorizes a new one. */
  readonly observe: (
    target: BoatExecutionTarget,
  ) => Effect.Effect<BoatReadyReceipt, BoatReadinessError>;
}

/** Coordinates the run's current authority, resource custody and authenticated guest readiness. */
export class BoatReadiness extends Context.Service<BoatReadiness, BoatReadinessService>()(
  "@sealant/workspaces/worker/boat-readiness/BoatReadiness",
) {}
