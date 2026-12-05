import type { BoatExecutionTarget } from "@sealant/validators";
import { Context, type Effect, type Redacted } from "effect";

import type { SealantTarget } from "../../../../sealantd/runtime/service.js";
import type { BoatDaemonObservation, BoatRecoveryOutcome, Failure } from "../shared.js";

/** A launched run's daemon: capture control over it, a read of whether it is up, its recovery. */
export interface BoatGuestControlService {
  /** Authenticated capture control for the original running or terminally held launch. */
  readonly control: (
    target: BoatExecutionTarget,
  ) => Effect.Effect<Redacted.Redacted<SealantTarget>, Failure>;
  /**
   * Whether the daemon of this run is up: its record, then one read of the agent's health for a
   * launch that was accepted (`running`) or fenced after it was issued (`held`). No tunnel and no
   * daemon probe. A failed read fails; it is never an exit.
   */
  readonly daemon: (target: BoatExecutionTarget) => Effect.Effect<BoatDaemonObservation, Failure>;
  /**
   * Capture-only restart on the original boot of a held launch, handed the recovery boot's secret
   * env (the capture token the executor was launched with, as the recovery sweep unsealed it).
   * The agent's typed refusals (`BOAT_AGENT_RECOVER_REFUSALS`) fail as `agent-refused`.
   */
  readonly recover: (
    target: BoatExecutionTarget,
    secretEnv: Redacted.Redacted<Readonly<Record<string, string>>>,
  ) => Effect.Effect<BoatRecoveryOutcome, Failure>;
}

/** Reaches only a launch that was accepted or held: never one still being made. */
export class BoatGuestControl extends Context.Service<BoatGuestControl, BoatGuestControlService>()(
  "@sealant/workspaces/runtime/boat/execution/control/BoatGuestControl",
) {}
