import type { BoatRunStoreError } from "@sealant/db";
import type { BoatRun, BoatRunInput } from "@sealant/validators";
import { Context, type Effect } from "effect";

import type { BoatAllocationError } from "../shared.js";

/** A run's create, resolved to the one VM Boat made for it. */
export interface BoatVmCreateService {
  /**
   * Resolves the run's create to a VM on record, and returns the run. `launch`: the launch that
   * may issue create; without it create is never issued for the first time, and a run that stopped
   * before create was issued is held as `run-stopped`. An issued create with no VM on record is
   * discovered by label, or replayed under its key inside the replay window, and the VM found is
   * adopted.
   */
  readonly resolve: (
    runId: string,
    launch: BoatRunInput | undefined,
  ) => Effect.Effect<BoatRun, BoatAllocationError | BoatRunStoreError>;
}

/** Issues create once, from the launch that wins it, and otherwise only finds or replays it. */
export class BoatVmCreate extends Context.Service<BoatVmCreate, BoatVmCreateService>()(
  "@sealant/workspaces/runtime/boat/vm/create/BoatVmCreate",
) {}
