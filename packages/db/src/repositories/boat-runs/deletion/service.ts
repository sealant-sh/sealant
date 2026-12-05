import type { BoatRun } from "@sealant/validators";
import { Context } from "effect";

import type { Failing } from "../shared.js";

export interface BoatRunDeletionRepoService {
  /**
   * Claims the first DELETE for `claimMs`, by the database's clock: only for a run that is stopping
   * or failed, whose VM nothing can start on again. A VM never bound is fenced by the same
   * statement. `undefined`: another call holds the claim, Boat's deletion operation is on record,
   * or Boat no longer has the VM.
   */
  readonly claimDeletion: (runId: string, claimMs: number) => Failing<BoatRun | undefined>;

  /** Gives up a claim whose DELETE request ended without Boat's answer. Only its own claim. */
  readonly lapseDeletionClaim: (run: BoatRun) => Failing<void>;

  /**
   * Records Boat's deletion operation for the VM. One operation per VM: another id, or another
   * VM, fails `target-conflict`. `completed` records the operation's completion and the VM's absence in
   * the same statement. A row already absent is returned as it is.
   */
  readonly recordDeletion: (
    runId: string,
    operation: {
      readonly id: string;
      readonly sandboxId: string;
      readonly completed: boolean;
    },
  ) => Failing<BoatRun>;
}

/**
 * A Boat run's VM deletion: the claim one caller holds, its lapse, and the deletion recorded.
 */
export class BoatRunDeletionRepo extends Context.Service<
  BoatRunDeletionRepo,
  BoatRunDeletionRepoService
>()("@sealant/db/repositories/boat-runs/deletion/BoatRunDeletionRepo") {}
