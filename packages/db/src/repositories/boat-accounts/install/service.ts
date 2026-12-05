import type { NATIVE_REOPEN_BOAT_FAILURES } from "@sealant/validators";
import { Context } from "effect";

import type { Failing, BoatKeyReportRecord, BoatLaunchReportRecord } from "../shared.js";

export interface BoatInstallRepoService {
  /** Replaces the key's last check report (`account`: an account id, or `default`). */
  readonly saveReport: (input: BoatKeyReportRecord) => Failing<void>;

  /** Every stored check report, by account (`default` for the env key). */
  readonly reports: () => Failing<ReadonlyMap<string, BoatKeyReportRecord>>;

  /**
   * The `sealant-deployment` label of the install's own account. Set once, the first time it is
   * asked for: to `preferred` (the operator's setting) when given, otherwise to a name sealant
   * makes. Never changed afterwards; a caller with a setting uses its setting.
   */
  readonly installDeployment: (preferred: string | undefined) => Failing<string>;

  /** The same, for the `sealant-owner` of the saved images built in the install's own account. */
  readonly installBuilderOwner: (preferred: string | undefined) => Failing<string>;

  /** Replaces a worker's launch report, and forgets reports no worker renewed for a day. */
  /**
   * Replaces a worker's launch report, stamped with the database's own clock (or `observedAt`, for a
   * test), and forgets reports no worker renewed for a day.
   */
  readonly reportLaunch: (
    input: Omit<BoatLaunchReportRecord, "observedAt"> & { readonly observedAt?: Date },
  ) => Failing<void>;

  /** Every worker's launch report observed at or after `since`, newest first. */
  /**
   * Every worker's launch report observed within the last `withinMs`, by the database's own clock,
   * newest first: hosts with skewed clocks neither drop a live worker nor keep a dead one.
   */
  readonly launchReports: (withinMs: number) => Failing<readonly BoatLaunchReportRecord[]>;

  /**
   * The cause of a deployment's quarantined builds may have cleared (its account's key was rotated,
   * or a check of it can start): each one quarantined for a Boat reason a person fixes
   * (`NATIVE_REOPEN_BOAT_FAILURES`), not reopened yet, is reopened, so the next launch builds it once
   * more. Answers how many.
   */
  readonly reopenQuarantined: (input: {
    readonly deploymentId: string;
    readonly at: Date;
    /** Only these reasons (what a check shows cleared); absent: every one (a key rotation). */
    readonly reasons?: readonly (typeof NATIVE_REOPEN_BOAT_FAILURES)[number][];
  }) => Failing<number>;
}

/**
 * The install's Boat bookkeeping: its own account's names, each key's last check report, each
 * worker's launch report, and reopening builds quarantined for a cause a person fixes.
 */
export class BoatInstallRepo extends Context.Service<BoatInstallRepo, BoatInstallRepoService>()(
  "@sealant/db/repositories/boat-accounts/install/BoatInstallRepo",
) {}
