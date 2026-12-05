import { Context } from "effect";

import type {
  Failing,
  BoatAccountRecord,
  BoatAccountOrganizationChange,
  BoatWalletOwner,
  BoatWalletResolution,
} from "../shared.js";

export interface BoatWalletRepoService {
  /**
   * Points the account at `organization`, as one statement under its row, guarded on the
   * organization the caller checked against (`expected`): what it makes from then on is made there,
   * and its key revision grows. Nothing it made before moves or waits: each VM, image, build and
   * full check stays recorded in the wallet it was made in, and every request about it names that
   * wallet. `install`: the same for the install's own key (`SEALANT_BOAT_ORGANIZATION` changed).
   */
  readonly changeOrganization: (
    owner: BoatWalletOwner,
    input: { readonly organization: string; readonly expected: string | null },
  ) => Failing<BoatAccountOrganizationChange>;

  /**
   * Image builds not finished (queued, building, or their cleanup pending) recorded in a wallet
   * other than the one the owner creates in now: reconciled with requests that name their own.
   */
  readonly buildsElsewhere: (
    owner: BoatWalletOwner,
  ) => Failing<readonly { readonly publicationId: string; readonly wallet: string | null }[]>;

  /**
   * Saved images recorded in a wallet other than the one the owner creates in now (ready,
   * retiring, or a removal pending): removed with requests that name their own wallet.
   */
  readonly imagesElsewhere: (owner: BoatWalletOwner) => Failing<
    readonly {
      readonly publicationId: string;
      readonly name: string;
      readonly wallet: string | null;
    }[]
  >;

  /** The install's own key's pin and kind; undefined before any process made its row. */
  readonly installWallet: () => Failing<
    { readonly organization: string | null; readonly keyKind: string | null } | undefined
  >;

  /**
   * Accounts the worker resolves: not removed, with no pin and a key not known to be an
   * organization's, or with objects whose wallet sealant does not know.
   */
  readonly listUnresolved: () => Failing<readonly BoatAccountRecord[]>;

  /**
   * Records where sealant found the owner's objects and, with `pin`, pins an owner not pinned yet,
   * as one statement under its row. The pin is for what the owner makes from then on: it waits for
   * nothing the owner made before, which keeps its own wallet, known or not.
   */
  readonly resolveWallets: (
    owner: BoatWalletOwner,
    resolution: BoatWalletResolution,
  ) => Failing<"pinned" | "recorded">;
}

/**
 * The wallet each Boat key creates in: its organization, the pin, and what was made in another.
 */
export class BoatWalletRepo extends Context.Service<BoatWalletRepo, BoatWalletRepoService>()(
  "@sealant/db/repositories/boat-accounts/wallet/BoatWalletRepo",
) {}
