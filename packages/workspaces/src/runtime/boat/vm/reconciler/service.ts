import type { BoatRunStoreError } from "@sealant/db";
import { Context, type Effect } from "effect";

import type { BoatVmSweep } from "../shared.js";

/** The sweep of the creates a launch left unresolved. */
export interface BoatVmReconcilerService {
  /**
   * Outside a launch: resolves what a launch left unresolved, and nothing more. A create that was
   * issued and has no VM on record is discovered by label, or replayed under its key inside the
   * window, and the VM found is adopted; a run that stopped before create was issued is held as
   * `run-stopped`. It issues no first create, binds nothing and exchanges nothing: a VM nothing
   * launched on stays unbound, and is removed on sealant's own record that nothing ran on it. So it
   * reads only the runs with no VM on record and no absence committed; a run with a VM, and one
   * Boat no longer has, is never in its page.
   */
  readonly reconcile: (input: {
    readonly limit: number;
    readonly after?: string;
  }) => Effect.Effect<BoatVmSweep, BoatRunStoreError>;
}

/** One bounded page a pass; a live launch owns its run until it finishes or its lease lapses. */
export class BoatVmReconciler extends Context.Service<BoatVmReconciler, BoatVmReconcilerService>()(
  "@sealant/workspaces/runtime/boat/vm/reconciler/BoatVmReconciler",
) {}
