import type { RuntimeAdapterId } from "@sealant/validators";
import { Context, type Effect } from "effect";

import type { WorkspaceRuntimeInstance } from "../../../schema.js";
import type {
  WorkspaceRuntimeInstanceRepoError,
  HostVmDiskRecord,
  HostVmBaseImageReference,
} from "../shared.js";

export interface WorkspaceRuntimeRemainsRepoService {
  /**
   * Every runtime with its own lifetime deadline that may still hold work: `ready`, `pending`
   * with an executor (a launch in progress or stranded), and `failed` with an executor whose
   * deadline has not passed yet (a retained launch, or an executor whose daemon exited and was
   * retained — its machine may still be up until the deadline ends it).
   */
  readonly listPreservationCandidates: () => Effect.Effect<
    readonly WorkspaceRuntimeInstance[],
    WorkspaceRuntimeInstanceRepoError
  >;

  /**
   * Ended executors (`failed` or `stopped`, naming an executor) that are capture-sourced — or
   * record no source, which fails closed — and that nothing settled: no retention is recorded and
   * no removal (`stopped`, `discarded`, `gone`) was observed. Their disk may still hold work that
   * no sweep would otherwise look at again (a terminal write that landed while the retention write
   * failed, a row from before retention existed). Retained launches are left to their own sweep.
   * The longest-unchanged first, at most `limit`.
   */
  readonly listUnsettledCaptureExecutors: (input: {
    readonly limit: number;
    /** Only these runtime resources (an exit event names one). */
    readonly resourceIds?: readonly string[];
  }) => Effect.Effect<readonly WorkspaceRuntimeInstance[], WorkspaceRuntimeInstanceRepoError>;

  /**
   * Stopped executors whose remains may still exist: `stopped`, naming an executor on one of
   * `adapters`, with no removal recorded (`removed_at` null) for at least `olderThanMs` since
   * they ended — a stop whose removal failed or whose worker died between ending the executor
   * and removing it. Never one whose disk something still needs: a retention recorded on its
   * drain record excludes it; and a capture-sourced run (or one whose source is unknown) is
   * listed only when the ledger recorded its removal final (`deletion_state` `deleted`) or the
   * owner discarded it — a removal voided, held or issued with its outcome unknown is the
   * ledger's to settle, never pre-empted. The longest-ended first, at most `limit`.
   */
  readonly listStoppedWithRemains: (input: {
    readonly adapters: readonly RuntimeAdapterId[];
    readonly olderThanMs: number;
    readonly limit: number;
  }) => Effect.Effect<readonly WorkspaceRuntimeInstance[], WorkspaceRuntimeInstanceRepoError>;

  /**
   * Record a `host-vm` executor's data disk and base image digest on its run's row, before its
   * runner container is created (see the columns). The launch's `pending` row must exist; a run
   * with none fails with `WorkspaceRuntimeInstanceRepoInvariantError`.
   */
  readonly recordHostVmDisk: (
    input: HostVmDiskRecord,
  ) => Effect.Effect<void, WorkspaceRuntimeInstanceRepoError>;

  /**
   * Every row that names a `host-vm` base image, with whether its executor's removal was
   * confirmed (`removed_at`). Base-image GC keeps a base image while any row naming it is not
   * removed, or names a data disk still on disk.
   */
  readonly listHostVmBaseImages: () => Effect.Effect<
    readonly HostVmBaseImageReference[],
    WorkspaceRuntimeInstanceRepoError
  >;
}

/**
 * What a runtime leaves behind: executors to preserve before their deadline or whose captures
 * are unsettled, stopped runtimes with remains, and host-VM disks and base images.
 */
export class WorkspaceRuntimeRemainsRepo extends Context.Service<
  WorkspaceRuntimeRemainsRepo,
  WorkspaceRuntimeRemainsRepoService
>()("@sealant/db/repositories/workspace-runtime-instances/remains/WorkspaceRuntimeRemainsRepo") {}
