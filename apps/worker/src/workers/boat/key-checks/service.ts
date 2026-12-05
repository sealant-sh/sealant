import type { BoatKeyRefreshOutcome } from "@sealant/workspaces";
import { Context, type Option } from "effect";

import type { StackCall } from "../shared.js";

/** The checks of every Boat key this worker holds: their reports, and what full checks left. */
export interface BoatKeyChecksService {
  /**
   * One pass of the full checks' sweep: whatever an interrupted check, or one whose cleanup Boat
   * refused, still holds in Boat (its VM, its snapshot) is deleted with its account's key.
   */
  readonly sweepKeyProofs: (
    now?: Date,
  ) => StackCall<readonly { readonly proofId: string; readonly outcome: string }[]>;
  /**
   * One pass of the key reports: every key whose report is older than a day (or `force`d) is
   * checked against Boat again and its report replaced; Boat not answering keeps the last one.
   */
  readonly refreshKeyReports: (pass?: {
    readonly force?: readonly string[];
    readonly now?: () => Date;
    readonly everyMs?: number;
  }) => StackCall<readonly BoatKeyRefreshOutcome[]>;
}

/** None where Boat is off for this worker. */
export class BoatKeyChecks extends Context.Service<
  BoatKeyChecks,
  Option.Option<BoatKeyChecksService>
>()("@sealant/worker/workers/boat/key-checks/BoatKeyChecks") {}
