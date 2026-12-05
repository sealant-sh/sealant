import { type WorkspaceRuntimeInstanceStopReason } from "@sealant/db";
import { Context, Effect, Schema } from "effect";

import type { WorkspaceStopOutcome } from "../../../worker/process-workspace-stop.js";
import type { RuntimeCallError } from "../../runtime-call.js";

/** The sweep's page could not be read, or its bounds are not a page. */
export class BoatConvergenceError extends Schema.TaggedError<BoatConvergenceError>()(
  "BoatConvergenceError",
  { code: Schema.Literals(["invalid-page", "unavailable"]) },
) {
  override get message(): string {
    return `Boat convergence: ${this.code}`;
  }
}

/**
 * What one pass did for one run. `stopped`, `draining`, `kept`, `busy`: what the shared stop
 * answered when nudged. `busy` also when another caller is releasing what the VM held right now
 * (the stop's own removal): nothing is left undone that is not being done. `cleaned`: Boat no longer has the VM and everything it held is released.
 * `discharging`: Boat no longer has it and something it held is not released yet. `held`: nothing
 * here can settle it (a create nobody can resolve, a VM this sweep may not touch). `skipped`:
 * nothing to do. `unavailable`: a read or the nudge failed; the next pass tries again.
 */
export type BoatConvergenceOutcome =
  | WorkspaceStopOutcome
  | "cleaned"
  | "discharging"
  | "held"
  | "skipped"
  | "unavailable";

/**
 * One bounded page of the runs with something left to settle (`BoatRunRepo.listUnsettled`); the
 * worker carries its cursor independently of the VM sweep and resources. A settled run is never in
 * a page, so every unsettled one is visited within ceil(unsettled / page) ticks whatever the
 * deployment's history.
 */
export interface BoatConvergenceSweep {
  readonly entries: readonly {
    readonly runId: string;
    readonly outcome: BoatConvergenceOutcome;
  }[];
  readonly next?: string;
}

/**
 * The shared stop (`processWorkspaceStop`), as the worker runs it for every runtime: the nudge
 * calls it and decides nothing itself.
 */
export type BoatSharedStop = (run: {
  readonly runId: string;
  readonly stopReason: WorkspaceRuntimeInstanceStopReason;
}) => Effect.Effect<WorkspaceStopOutcome, RuntimeCallError>;

/**
 * What stays Boat's own once its stop is the shared path's, swept every 30 s:
 *
 *  - **No VM.** A run whose create was never issued, or whose VM Boat never made: the shared stop
 *    never calls the adapter for a run that names no VM, so the conclusion that Boat holds none
 *    (`never-created`) and the release of its publication pin stay here. A create nobody can
 *    resolve is held for an operator, and its owner's discard ends the session while the run's
 *    row and its pin stay held.
 *  - **Cleanup.** A VM Boat no longer has, by its own committed word, whose gateway, tunnel slot
 *    or publication pin are not released yet: released here
 *    (`BoatRemoval.cleanup`, which never asks Boat anything and never sends DELETE). And a
 *    deletion Boat accepted whose operation is on record and not complete is polled here, so it
 *    ends whatever a read of the VM answers; that sends no DELETE either.
 *  - **The nudge.** A run that is stopping or failed and still has a VM: the shared stop is
 *    called for it, as the expiry reaper calls it. The nudge decides nothing: whether the VM is
 *    drained, kept, recovered or deleted is the shared path's decision, on its own evidence. It is
 *    not called while a removal of the VM is in flight: a deletion operation on record and not
 *    complete is polled, and a DELETE another caller has out is left to that caller. Once Boat's
 *    absence is committed, in this visit or before it, the shared stop reads it (`inspect`
 *    answers `missing` from the run's row) and records the run stopped without a drain.
 *
 * One VM is deleted from here, on sealant's own record that nothing ran on it: a VM adopted by its
 * labels after its run was already recorded stopped (a create whose reply was lost, found later),
 * which was never bound and which no stop will ever visit again.
 *
 * A VM kept because its FINAL cannot be confirmed is kept without bound, by design: nothing
 * discards it automatically. The sweep visits it on every tick and says so once an hour per kept
 * run; a create nobody can resolve is said as often.
 */
export class BoatConvergence extends Context.Service<
  BoatConvergence,
  {
    readonly reconcile: (input: {
      readonly limit: number;
      readonly after?: string;
      readonly stop: BoatSharedStop;
    }) => Effect.Effect<BoatConvergenceSweep, BoatConvergenceError>;
  }
>()("@sealant/workspaces/runtime/boat/convergence/BoatConvergence") {}

export { BOAT_KEPT_REPORT_MS } from "../kept-report.js";

/**
 * The sweep's entries an operator should hear about now. What nothing is settling (`discharging`,
 * `unavailable`) is said on every pass. A run held as it is (`held`: a kept VM, a create nobody
 * can resolve) is visited on every tick for as long as it is held, and is said when first met and
 * then once a period (`due`). A stop still draining or busy is at work, and a kept one is reported
 * by the sweep itself.
 */
export const boatConvergenceObligations = (
  entries: BoatConvergenceSweep["entries"],
  due: (runId: string) => boolean,
): BoatConvergenceSweep["entries"] =>
  entries.filter(
    (entry) =>
      entry.outcome === "discharging" ||
      entry.outcome === "unavailable" ||
      (entry.outcome === "held" && due(entry.runId)),
  );
