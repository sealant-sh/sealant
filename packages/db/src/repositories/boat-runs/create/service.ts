import type { BoatRun, BoatRunInput } from "@sealant/validators";
import { Context } from "effect";

import type { Failing } from "../shared.js";

export interface BoatRunCreateRepoService {
  /**
   * Reserves the run's row, its key and its disk lineage, under the run's publication pin. A
   * second reservation of the same run returns the first; one that names another source or
   * workspace fails `binding-conflict`.
   */
  readonly reserve: (input: BoatRunInput, manifestDigest: string) => Failing<BoatRun>;

  /**
   * Whether a launch asks for exactly what the run was reserved for: the same deployment,
   * workspace, launch attempt, publication (its whole record), image scope, source kind and
   * resources. Retries may not substitute another source or run.
   */
  readonly sameLaunch: (input: BoatRunInput, manifestDigest: string) => Failing<boolean>;

  /**
   * Issues create: `create_issued_at` is the database's `now()`. Only the caller this succeeds
   * for may send create; everyone else only discovers, or replays under the same key.
   */
  readonly issueCreate: (runId: string) => Failing<BoatRun>;

  /** Records the VM Boat made, or one found carrying the run's labels. A run never changes VM. */
  readonly adopt: (runId: string, sandboxId: string) => Failing<BoatRun>;

  readonly hold: (
    runId: string,
    reason: NonNullable<BoatRun["heldReason"]>,
    conflictingSandboxes?: readonly string[],
  ) => Failing<BoatRun>;

  /**
   * Boat returned the exact labelled VM. `created`: Boat reported it past creation, so from now on
   * a 404 for it can only mean it is gone. Returns the stored row: an absence another observer
   * committed first stands.
   */
  readonly seen: (runId: string, sandboxId: string, created: boolean) => Failing<BoatRun>;

  /**
   * Boat answered a typed 404 for the VM. It is absence only for a VM seen past creation: without
   * that nothing is written. Returns the stored row; the first absence stands.
   */
  readonly recordNotFound: (runId: string, sandboxId: string) => Failing<BoatRun>;

  /**
   * Boat holds no VM for the run: create was never issued, or Boat definitively refused it under
   * the run's key. Only for a run with no VM on record.
   */
  readonly recordNeverCreated: (runId: string) => Failing<BoatRun>;

  /**
   * Boat definitively refused the first create sent under the run's key. Records never-created
   * only while no replay under the key was marked (`markReplay`): a replay marked first may make
   * the VM, which the refusal says nothing of. Returns the stored row: absent, or still tracked.
   */
  readonly recordFirstCreateRefused: (runId: string) => Failing<BoatRun>;

  /**
   * Marks a replay of create under the run's key, before it is sent: `replay_issued_at` is the
   * database's `now()` of the first one. Only for a row not yet absent. Returns the stored row: one
   * already absent (a refusal of the first create recorded first) sends no replay.
   */
  readonly markReplay: (runId: string) => Failing<BoatRun>;
}

/**
 * A Boat run's create: its reservation, the one issue of create under its key, and what Boat
 * answered about the VM.
 */
export class BoatRunCreateRepo extends Context.Service<
  BoatRunCreateRepo,
  BoatRunCreateRepoService
>()("@sealant/db/repositories/boat-runs/create/BoatRunCreateRepo") {}
