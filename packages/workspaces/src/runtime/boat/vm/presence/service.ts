import type { BoatRunStoreError } from "@sealant/db";
import type { BoatRun } from "@sealant/validators";
import { Context, type Effect } from "effect";

import type { BoatPresence } from "../shared.js";

/** Whether Boat still has a run's VM. The only reader of it. */
export interface BoatVmPresenceService {
  /**
   * Reads the run's VM from Boat and records what it said: its creation seen, or its absence.
   * A committed absence is returned without asking Boat again.
   */
  readonly observe: (run: BoatRun) => Effect.Effect<BoatPresence, BoatRunStoreError>;
}

/** Only `absent` is terminal, and only Boat's own answer, never time or a lease, records it. */
export class BoatVmPresence extends Context.Service<BoatVmPresence, BoatVmPresenceService>()(
  "@sealant/workspaces/runtime/boat/vm/presence/BoatVmPresence",
) {}
