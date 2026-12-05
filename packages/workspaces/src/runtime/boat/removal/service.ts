import { type BoatRun } from "@sealant/validators";
import { Context, Effect, Schema } from "effect";

import type { BoatApi } from "../api.js";

/**
 * Why a removal did not finish. `held`: the run is not this removal's to remove as it stands (it is
 * not stopping, its records disagree, its caller holds nothing that authorizes deleting a VM a
 * daemon may have run on, Boat answered for another VM or another operation). `unavailable`: Boat
 * or the database did not answer.
 *
 * `requested` says whether a DELETE may have reached Boat: this call sent one, another call's is
 * in flight, or an earlier call's operation is on record. `false` means this call sent Boat nothing
 * and knows of no deletion in progress, which is the only failure a caller may take for a
 * definitive refusal. `recorded` says Boat's deletion operation is on record: Boat accepted the
 * deletion, and what failed is only this call's reading of how far it is.
 */
export class BoatRemovalError extends Schema.TaggedError<BoatRemovalError>()("BoatRemovalError", {
  code: Schema.Literals(["held", "unavailable"]),
  requested: Schema.Boolean,
  recorded: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(false))),
}) {
  override get message(): string {
    return `Boat removal: ${this.code}`;
  }
}

export interface BoatRemovalOptions {
  /**
   * Whether the caller holds what authorizes deleting a VM a daemon may have run on: the capture
   * ledger's deletion ticket, the owner's discard, or the agent's own answer that there is nothing
   * to save. Asked only for such a VM, and only when a DELETE is about to be sent: a VM Boat no
   * longer has is only cleaned up, a recorded deletion operation is only polled, and a VM no
   * launch was ever pushed to (never bound, or its execution aborted) is the removal's own to
   * delete, by sealant's own record that nothing ran on it. Absent: not authorized.
   */
  readonly authorized?: Effect.Effect<boolean>;
}

/**
 * `removed`: Boat no longer has the VM and every obligation of it is discharged. `discharging`:
 * Boat no longer has the VM and an obligation (the gateway on another host, say) could not be
 * discharged on this pass; the next cleanup retries it alone. `deleting`: Boat still says the
 * deletion is in progress, and nothing was released.
 */
export type BoatRemovalOutcome = "removed" | "discharging" | "deleting";

/**
 * The one deletion of a Boat VM. It decides nothing about the work on the VM: its caller says
 * whether it holds what authorizes deleting one a daemon may have run on (`authorized`), and the
 * removal sends DELETE to such a VM only then. It is resumable from every point, and absence is
 * only ever Boat's own answer.
 *
 * In order: observe the VM; if Boat no longer has it, discharge and stop. If a deletion operation
 * is already on record, poll it and never send DELETE again. Otherwise check the authorization,
 * fence the run (hold a launch that may have been pushed, abort one that never was, freeze its
 * tunnel), claim the deletion on the run's row by one guarded statement, then send DELETE. The
 * claim serializes the first DELETE: of two calls with nothing on record, one sends it and the
 * other waits for what it records. The operation id is written to the row before any wait; the
 * wait for `completed` is bounded (20 s by default). `completed` is recorded with the VM's absence
 * in one statement, which also erases the sealed launch. Then what the VM held is released: the
 * gateway removed and the tunnel slot released if the run has one, then the publication pin.
 * Until the absence is committed nothing is.
 *
 * It is not the only observer of its own deletion. Boat answers 404 for the VM soon after a
 * DELETE, often while the operation still reads `processing`. The removal reads the VM itself
 * while it waits, and anything else that reads the VM then (the exit reconciler's `inspect`, a
 * second stop) commits that absence too and may discharge on it.
 * So once its DELETE is out, the removal takes a committed absence for the deletion's end wherever
 * it meets one: a row already absent, an operation that can no longer be recorded or polled, a
 * wait that ran out. It then releases what the VM held in the same call. Only the committed absence
 * counts: never a failed read, a timeout, or a 404 for a VM Boat was never seen to report past
 * creation.
 */
export class BoatRemoval extends Context.Service<
  BoatRemoval,
  {
    readonly remove: (
      run: BoatRun,
      options?: BoatRemovalOptions,
    ) => Effect.Effect<BoatRemovalOutcome, BoatRemovalError>;
    /**
     * Releases what a VM Boat no longer has still holds, and nothing else: nothing is read from
     * Boat, nothing is fenced and no DELETE is ever sent. `present`: no absence of the VM is
     * committed, so nothing was released. `busy`: another caller is releasing what the same VM
     * held right now (the removal's own release, another cleanup), or the run's gateway is held
     * for a moment: nothing failed, nothing was done twice, and that caller or the next pass
     * finishes it.
     */
    readonly cleanup: (
      run: BoatRun,
    ) => Effect.Effect<"removed" | "discharging" | "present" | "busy", BoatRemovalError>;
  }
>()("@sealant/workspaces/runtime/boat/removal/BoatRemoval") {}

/** The root supplies the allocation account; this service never discovers credentials. */
export class BoatRemovalProvider extends Context.Service<
  BoatRemovalProvider,
  {
    readonly api: Pick<BoatApi, "deleteSandbox" | "getDeletion">;
    /**
     * How long one removal waits for Boat's deletion operation to complete, so the removal is
     * recorded by the call that issued it rather than a later pass. Default 20 s.
     */
    readonly deletionWaitMs?: number;
    /** How long a removal waits for the gateway host lock, and how often it tries. Default `BOAT_REMOVAL_FREEZE`. */
    readonly freeze?: { readonly waitMs: number; readonly pollMs: number };
  }
>()("@sealant/workspaces/runtime/boat/removal/BoatRemovalProvider") {}

/**
 * How long a removal waits to freeze its run's tunnel while a configuration of the same run is at
 * the gateway host, and how often it tries. The host lock is tried, never queued for, and it is
 * held across one gateway mutation (a few seconds of Docker calls, by a link job, the sweep or a
 * launch). Without the wait a stop that met one failed at once, before anything was asked of
 * Boat, and the VM waited for the next pass.
 */
export const BOAT_REMOVAL_FREEZE = { waitMs: 15_000, pollMs: 500 } as const;

/**
 * How long a claim on the first DELETE keeps every other call from sending one. A call that
 * claimed and vanished (its worker died before, or while, the DELETE was sent) may have reached
 * Boat: nothing sends another until this has passed, which is twice the longest one Boat request
 * can take, and then only after reading the exact owned VM from Boat again. A call whose DELETE
 * request ended without Boat's answer gives its claim up itself, so the next pass asks at once.
 */
export const BOAT_REMOVAL_CLAIM_MS = 180_000;
