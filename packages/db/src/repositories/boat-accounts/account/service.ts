import { Context } from "effect";

import type { Failing, BoatAccountRecord, BoatAccountSealedKey } from "../shared.js";

export interface BoatAccountRepoService {
  readonly create: (input: {
    readonly id: string;
    readonly label: string;
    readonly sealedKey: string;
    readonly keyId: string;
    /**
     * The wallet every request for the account names: an organization's id or `personal`; absent
     * for an organization's key. A personal key is always stored with one.
     */
    readonly organization?: string;
    /** What the key is, as its check observed it; null: not observed (then it is pinned). */
    readonly keyKind: "personal" | "organization" | null;
  }) => Failing<BoatAccountRecord>;

  /** The account whatever its state, removed included; never its key. */
  readonly get: (id: string) => Failing<BoatAccountRecord | undefined>;

  /** The account a deployment label belongs to, removed included. */
  readonly getByDeployment: (deploymentId: string) => Failing<BoatAccountRecord | undefined>;

  /** Every account not removed, oldest first. */
  readonly list: () => Failing<readonly BoatAccountRecord[]>;

  /** The sealed key of an account not removed; undefined once it is removed, or unknown. */
  readonly sealedKey: (id: string) => Failing<BoatAccountSealedKey | undefined>;

  /** The key's revision, read without the key: how a holder of a client learns of a rotation. */
  readonly keyRevision: (id: string) => Failing<number | undefined>;

  /**
   * Replaces the key of an account that is in use and not being removed, guarded on the revision
   * the caller checked the new key against: of two rotations at once, one writes.
   */
  readonly rotate: (
    id: string,
    input: { readonly sealedKey: string; readonly keyId: string; readonly revision: number },
  ) => Failing<BoatAccountRecord>;

  /** Records what the key is, as a check observed it. */
  readonly setKeyKind: (id: string, keyKind: "personal" | "organization") => Failing<void>;

  /** The accounts not removed that have ever had a run: the ones Boat's sweeps visit. */
  readonly listWithRuns: () => Failing<readonly BoatAccountRecord[]>;
}

/**
 * The install's stored Boat accounts and their sealed keys.
 */
export class BoatAccountRepo extends Context.Service<BoatAccountRepo, BoatAccountRepoService>()(
  "@sealant/db/repositories/boat-accounts/account/BoatAccountRepo",
) {}
