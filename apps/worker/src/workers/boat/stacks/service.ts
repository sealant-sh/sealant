import type { BoatCreateWallet } from "@sealant/db";
import type { BoatAccountId, BoatAccountStacks } from "@sealant/workspaces";
import { Context } from "effect";

import type { BoatStack, StackCall } from "../shared.js";

/**
 * Every Boat account's stack on this worker: the install's own account's, built at start where the
 * worker has its key, and each stored account's, built once per process on first use.
 */
export interface BoatStacksService {
  /** The install's own account, where the worker has its key. */
  readonly fallback: BoatStack | undefined;
  /** The stack of an account, built once per process; `undefined` for one unknown or removed. */
  readonly stackOf: (accountId: BoatAccountId) => StackCall<BoatStack | undefined>;
  /** The stack of the account a run was created under. */
  readonly ofRun: (runId: string) => StackCall<BoatStack | undefined>;
  /** How the account router and the catalog find a stack: by launch, run, VM or deployment. */
  readonly routing: BoatAccountStacks;
  /** The accounts Boat's sweeps visit on this tick: the default one first. */
  readonly swept: () => StackCall<readonly BoatStack[]>;
  /** Forgets a removed account's stack, so nothing builds it from this process again. */
  readonly forget: (accountId: string) => void;
  /** The wallet an account creates in now (the install's own key's: `null`). */
  readonly createWallet: (accountId: BoatAccountId) => StackCall<BoatCreateWallet>;
}

/** Holds the stacks only: each stack's owners and catalogs live in the keyed maps. */
export class BoatStacks extends Context.Service<BoatStacks, BoatStacksService>()(
  "@sealant/worker/workers/boat/stacks/BoatStacks",
) {}
