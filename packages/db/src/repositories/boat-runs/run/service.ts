import type { BoatRun } from "@sealant/validators";
import { Context } from "effect";

import type { Failing } from "../shared.js";

export interface BoatRunRepoService {
  readonly get: (runId: string) => Failing<BoatRun | undefined>;

  /**
   * The one run a deployment holds for a VM: `(deployment_id, sandbox_id)` is unique. What a caller
   * that knows only the VM reads, since the runtime row's `reference` is rewritten to
   * `boat:<sandbox>` and names no run.
   */
  readonly getBySandbox: (input: {
    readonly deploymentId: string;
    readonly sandboxId: string;
  }) => Failing<BoatRun | undefined>;

  /**
   * Which runs, of any deployment of this install, name a VM: what a caller that knows only the VM
   * reads to find the account whose key answers for it. Boat's VM ids are its own and unique, so
   * this is one run, or none; more than one is a conflict for the caller to refuse.
   */
  readonly locateSandbox: (sandboxId: string) => Failing<
    readonly {
      readonly runId: string;
      readonly deploymentId: string;
      readonly accountId: string | null;
    }[]
  >;

  readonly list: (input: {
    readonly deploymentId: string;
    readonly limit: number;
    readonly after?: string;
  }) => Failing<readonly string[]>;

  /**
   * The live runs of a deployment that hold a tunnel on one gateway host: bound, not launched
   * without resources, their run active, their tunnel reservation there unreleased. Ended runs are
   * never read, so a page costs the same however many runs the deployment has had. Same order and
   * cursor as `list`.
   */
  readonly listTunnelled: (input: {
    readonly deploymentId: string;
    readonly gatewayHostId: string;
    readonly limit: number;
    readonly after?: string;
  }) => Failing<readonly string[]>;

  /**
   * The runs of a deployment that hold a sealed bearer for a VM Boat may still have. Same order
   * and cursor as `list`.
   */
  readonly listBearing: (input: {
    readonly deploymentId: string;
    readonly limit: number;
    readonly after?: string;
  }) => Failing<readonly string[]>;

  /**
   * The runs whose create is not resolved: no VM on record and no absence committed (reserved,
   * issued, or held without a VM). Everything the VM sweep can change is one of them; a run with a
   * VM, and one Boat no longer has, is never read. Same order and cursor as `list`.
   */
  readonly listUnresolved: (input: {
    readonly deploymentId: string;
    readonly limit: number;
    readonly after?: string;
  }) => Failing<readonly string[]>;

  /**
   * The runs with something left to settle, which is everything the convergence sweep can change.
   * A run is one of them while any of these holds, each read from the column its own writer sets:
   *
   *  - Boat's absence of its VM is not committed (`absent_at` is null): it may hold a VM.
   *  - Its tunnel slot is not released (`boat_tunnels.released_at` is null).
   *  - Its publication pin is not released (`native_publication_consumers.state`).
   *  - Its stop is not recorded: its runtime row is stopping or failed, and not `stopped`.
   *  - It never had a VM and its capture record is not ended.
   *
   * A run with none of them is settled. An ended run that had a VM is never read again, however
   * many the deployment has had; of the ones that never had a VM, the capture record is read by
   * its key. Same order and cursor as `list`.
   */
  readonly listUnsettled: (input: {
    readonly deploymentId: string;
    readonly limit: number;
    readonly after?: string;
  }) => Failing<readonly string[]>;

  readonly isActive: (runId: string) => Failing<boolean>;

  /**
   * A live launch owns this run and its VM: its runtime row is pending and names a launch owner
   * whose lease has not lapsed (by the database clock). Sweeps leave it alone until the launch
   * finishes or its lease lapses; only then do they adopt it.
   */
  readonly launchInFlight: (runId: string) => Failing<boolean>;

  /**
   * How long ago create was issued, by the database's clock, in milliseconds. `undefined`: create
   * was never issued.
   */
  readonly createAgeMs: (runId: string) => Failing<number | undefined>;
}

/**
 * Reads of a deployment's Boat runs: one run, its VM, and the pages each sweep walks.
 */
export class BoatRunRepo extends Context.Service<BoatRunRepo, BoatRunRepoService>()(
  "@sealant/db/repositories/boat-runs/run/BoatRunRepo",
) {}
