import type { BoatExecutionTarget, BoatRunInput } from "@sealant/validators";
import { Context, type Effect } from "effect";

import type { Failure } from "../shared.js";

/** A launch's VM: created or adopted, bound to its current boot, and its bearer exchanged. */
export interface BoatVmLaunchService {
  /**
   * For a launch: the run's VM, created or adopted, with its current boot bound as the run's
   * target and the bearer exchanged. Only a launch issues create and only a launch binds.
   */
  readonly prepare: (input: BoatRunInput) => Effect.Effect<BoatExecutionTarget, Failure>;
}

/** Does not stage payloads, issue launches, start a daemon, delete a VM or release pins. */
export class BoatVmLaunch extends Context.Service<BoatVmLaunch, BoatVmLaunchService>()(
  "@sealant/workspaces/runtime/boat/vm/launch/BoatVmLaunch",
) {}
