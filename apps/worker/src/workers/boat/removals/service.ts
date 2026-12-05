import { Context, type Option } from "effect";

import type { StackCall } from "../shared.js";

/** The removals of Boat accounts asked for, as this worker carries them out. */
export interface BoatAccountRemovalsService {
  /**
   * One pass of the removals asked for: each such account's saved images are deleted from its Boat
   * account (through its catalog, which refuses any still pinned), and once it holds none and has
   * no run left to settle, its sealed key is erased.
   */
  readonly reconcileRemovals: () => StackCall<
    readonly { readonly accountId: string; readonly outcome: "removed" | "pending" }[]
  >;
}

/** Only a worker that builds images removes them: none on any other, and where Boat is off. */
export class BoatAccountRemovals extends Context.Service<
  BoatAccountRemovals,
  Option.Option<BoatAccountRemovalsService>
>()("@sealant/worker/workers/boat/removals/BoatAccountRemovals") {}
