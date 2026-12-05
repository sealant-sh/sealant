import { Context } from "effect";

import type {
  Failing,
  BoatWalletOwner,
  BoatObjectRef,
  BoatObjectWallet,
  BoatUnreachableObjects,
  BoatUnknownObjects,
} from "../shared.js";

export interface BoatObjectWalletRepoService {
  /**
   * What Boat has in none of the wallets the key can bill: saved images by snapshot name, runs by id,
   * image builds by publication id.
   */
  readonly unreachable: (owner: BoatWalletOwner) => Failing<BoatUnreachableObjects>;

  /** What the owner may hold in Boat whose wallet sealant does not know. */
  readonly unknownObjects: (owner: BoatWalletOwner) => Failing<BoatUnknownObjects>;

  /** The wallet a request about one of the owner's objects names (`BoatObjectWallet`). */
  readonly objectWallet: (owner: BoatWalletOwner, ref: BoatObjectRef) => Failing<BoatObjectWallet>;

  /**
   * Records where an object of unknown wallet was found, or that Boat has it in none of the wallets
   * the key can bill (`unreachable`: a run's VM is then absent on that basis, and nothing waits on
   * it), or that Boat's answers prove a saved image gone (`gone`: recorded removed). Only rows whose
   * wallet is still unknown change.
   */
  readonly recordObjectWallet: (
    owner: BoatWalletOwner,
    ref: BoatObjectRef,
    found: { readonly wallet: string | null } | "unreachable" | "gone",
  ) => Failing<void>;
}

/**
 * The wallet of each object a Boat key made (a VM, a saved image, a build, a full check): the
 * wallet a request about it names, and what sealant found when it did not know.
 */
export class BoatObjectWalletRepo extends Context.Service<
  BoatObjectWalletRepo,
  BoatObjectWalletRepoService
>()("@sealant/db/repositories/boat-accounts/object-wallet/BoatObjectWalletRepo") {}
