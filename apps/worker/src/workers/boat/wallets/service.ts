import { Context, type Effect, type Option } from "effect";

import type { StackCall } from "../shared.js";

/** Where Boat things whose wallet sealant does not know are, and the owners it has not pinned. */
export interface BoatWalletResolverService {
  /**
   * One pass that finds where unknown objects are and pins the owners sealant has not pinned,
   * then applies the install's wallet setting if it changed. Per owner that was not already
   * resolved: what the pass did.
   */
  readonly resolveWallets: () => StackCall<
    readonly { readonly accountId: string; readonly outcome: string }[]
  >;
  /**
   * The pass above as the worker's start runs it, in the background (nothing in the worker waits
   * on it): this ends once it has.
   */
  readonly startup: Effect.Effect<void>;
  /**
   * One pass over what is recorded in another wallet than its account's now: unfinished builds
   * reconciled there, and saved images removed there. Only a worker that builds images has one.
   */
  readonly removeImagesElsewhere:
    | (() => StackCall<
        readonly {
          readonly accountId: string;
          readonly removed: number;
          readonly pending: number;
        }[]
      >)
    | undefined;
}

/** None where Boat is off for this worker. */
export class BoatWalletResolver extends Context.Service<
  BoatWalletResolver,
  Option.Option<BoatWalletResolverService>
>()("@sealant/worker/workers/boat/wallets/BoatWalletResolver") {}
