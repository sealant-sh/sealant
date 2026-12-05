import { Context, Effect, Schema } from "effect";

import {
  ConnectMaterialError,
  type WebSocketConnectMaterial,
} from "../../../sealantd/runtime/service.js";
import type { SealantTargetDerivationOptions } from "../../../sealantd/target.js";

/**
 * Why a Boat run's control connection was not opened. `refused`: the run is not this deployment's
 * Boat run on that sandbox (for `connectMaterial`, its current one: ready and not stopping), or
 * Boat reports a VM that is not the one sealant launched.
 * `unavailable`: the database, the sealed record or Boat's API failed. The message never carries
 * the provider key, the run's bearer or the hosted cookie.
 */
export class BoatControlError extends Schema.TaggedError<BoatControlError>()("BoatControlError", {
  reason: Schema.Literals(["refused", "unavailable"]),
}) {
  override get message(): string {
    return `Boat interactive control ${this.reason}`;
  }
}

/**
 * Fresh connect material for one control connection to a running Boat run: the run's control URL,
 * its bearer and the hosted-proxy headers, with the hosted cookie Boat issued the run (reused for
 * a minute: Boat's hosted token is stable, SLNT-1410).
 */
export class BoatControlMaterial extends Context.Service<
  BoatControlMaterial,
  {
    readonly connectMaterial: (
      runId: string,
      sandboxId: string,
    ) => Effect.Effect<WebSocketConnectMaterial, BoatControlError>;
    /**
     * The same material for the worker's drains, which must reach a daemon whose run is stopping
     * or never became ready: its FINAL flush is what they are there to ask for. It requires only
     * this deployment's run, on this sandbox, with the bearer its launch sealed, and Boat's own
     * labels on the VM. It opens nothing for another deployment's run or another sandbox. Never
     * for a caller that acts for a user: exec jobs and the API use `connectMaterial`.
     */
    readonly drainMaterial: (
      runId: string,
      sandboxId: string,
    ) => Effect.Effect<WebSocketConnectMaterial, BoatControlError>;
  }
>()("@sealant/workspaces/runtime/boat/control-material/BoatControlMaterial") {}

/**
 * Control material for any run of the install, opened with the key of the account the run was
 * created under: the API's routing over each account's own {@link BoatControlMaterial}. A tag of its
 * own, so a consumer that yields one account's control never gets the router, nor the reverse.
 */
export class BoatRunControl extends Context.Service<
  BoatRunControl,
  BoatControlMaterial["Service"]
>()("@sealant/workspaces/runtime/boat/control-material/BoatRunControl") {}

/** A Boat control refusal or outage as the target's connect failure; the reason only. */
const connectFailure = (error: BoatControlError) =>
  new ConnectMaterialError({ message: error.message, cause: error });

/** The target-derivation hook, one fresh connect material per WebSocket upgrade. */
export const boatConnectMaterial =
  (
    service: BoatControlMaterial["Service"],
  ): NonNullable<SealantTargetDerivationOptions["boatConnectMaterial"]> =>
  (runId, sandboxId) =>
    service.connectMaterial(runId, sandboxId).pipe(Effect.mapError(connectFailure));

/**
 * The same hook for the worker's own drains (the stop consumer, the reapers, the recovery sweep
 * and the exit reconciler): it opens for a run that is stopping or never became ready.
 */
export const boatDrainConnectMaterial =
  (
    service: BoatControlMaterial["Service"],
  ): NonNullable<SealantTargetDerivationOptions["boatConnectMaterial"]> =>
  (runId, sandboxId) =>
    service.drainMaterial(runId, sandboxId).pipe(Effect.mapError(connectFailure));
