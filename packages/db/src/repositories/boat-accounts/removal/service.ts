import { Context } from "effect";

import type { Failing, BoatAccountRecord, BoatAccountRemovalRequest } from "../shared.js";

export interface BoatAccountRemovalRepoService {
  /**
   * The VMs of the account's runs that Boat may still have: no absence committed, a VM on record,
   * with the wallet each was made in (undefined: not known).
   */
  readonly liveSandboxes: (id: string) => Failing<
    readonly {
      readonly runId: string;
      readonly sandboxId: string;
      readonly wallet: string | null | undefined;
    }[]
  >;

  /**
   * The names of the saved images sealant built in the account that Boat may still hold: the ones
   * launches use, and the ones retiring or whose removal is pending.
   */
  readonly heldImages: (id: string) => Failing<
    readonly {
      readonly name: string;
      /** The wallet it was made in (null: the key's only one); undefined: not known. */
      readonly wallet: string | null | undefined;
    }[]
  >;

  /**
   * The account's runs whose create was issued and whose VM is not on record yet: Boat may hold a
   * VM for them that only the key they were created under can find.
   */
  readonly unresolvedCreates: (id: string) => Failing<number>;

  /**
   * Stops every new use of the account, unless it still has runs Boat may hold a VM for or an
   * image build in flight; then it says how many and changes nothing. Serialized with a run's
   * reservation under the account (which takes the same row), so no run is reserved after it.
   */
  readonly requestRemoval: (id: string) => Failing<BoatAccountRemovalRequest>;

  /** The accounts a removal was asked for and not finished. */
  readonly listRemoving: () => Failing<readonly BoatAccountRecord[]>;

  /**
   * The removal's end: the sealed key is erased. Only for an account whose removal was asked, and
   * only once Boat holds nothing sealant made under the key, as one statement under the account's
   * row reads it: no run whose VM's absence is not committed, no image reserved, building, held or
   * pending removal. `held`: something is still there, and nothing was changed.
   */
  readonly finishRemoval: (id: string) => Failing<"removed" | "held">;
}

/**
 * A stored account's removal: what Boat may still hold under its key, the request, and the end
 * that erases the key.
 */
export class BoatAccountRemovalRepo extends Context.Service<
  BoatAccountRemovalRepo,
  BoatAccountRemovalRepoService
>()("@sealant/db/repositories/boat-accounts/removal/BoatAccountRemovalRepo") {}
