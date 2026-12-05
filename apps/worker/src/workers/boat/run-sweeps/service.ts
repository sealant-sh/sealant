import type { ResourceWorkspaceLink } from "@sealant/db";
import type { BoatResourcesOutcome } from "@sealant/workspaces";
import { Context, type Option } from "effect";

import type { BoatWorkerStack, StackCall } from "../shared.js";

/** What Boat's sweeps do with every account's runs on this worker. */
export interface BoatRunSweepsService {
  /** The accounts Boat's sweeps visit on this tick: the default one first. */
  readonly sweptStacks: () => StackCall<readonly BoatWorkerStack[]>;
  /** The resource links Boat runs of every account reach through this worker's gateway. */
  readonly reach: (() => StackCall<readonly ResourceWorkspaceLink[]>) | undefined;
  /**
   * At worker start, the carriers of the live runs with a tunnel through this worker's gateway,
   * of every account: a restart dropped every one. None to reopen without a gateway.
   */
  readonly reopenCarriers: (() => StackCall<{ readonly runIds: readonly string[] }>) | undefined;
  /**
   * At worker start: opens every live run's sealed bearer once and says, per run, which do not
   * open. A session whose bearer does not open cannot be drained. It never fails.
   */
  readonly verifyBearers:
    | (() => StackCall<{ readonly checked: number; readonly unopened: readonly string[] }>)
    | undefined;
  /**
   * A link was written or removed for this live run: configure it now, in its turn with the
   * sweep, with its own account's owners. A no-op for a run that needs nothing, and for every
   * run without a gateway here.
   */
  readonly applyLink: ((runId: string) => StackCall<BoatResourcesOutcome>) | undefined;
}

/** None where Boat is off for this worker. */
export class BoatRunSweeps extends Context.Service<
  BoatRunSweeps,
  Option.Option<BoatRunSweepsService>
>()("@sealant/worker/workers/boat/run-sweeps/BoatRunSweeps") {}
