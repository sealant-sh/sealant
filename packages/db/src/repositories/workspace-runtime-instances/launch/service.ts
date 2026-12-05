import type { RuntimeAdapterId } from "@sealant/validators";
import { Context, type Effect } from "effect";

import type { WorkspaceRuntimeInstance } from "../../../schema.js";
import type { WorkspaceRuntimeInstanceRepoError } from "../shared.js";

export interface WorkspaceRuntimeLaunchRepoService {
  /**
   * Launches that failed after their capture-sourced runtime became ready and were kept
   * (`failed` with `LAUNCH_RETAINED_ERROR_CODE`): each still holds a runtime to drain and stop.
   */
  readonly listRetainedLaunches: () => Effect.Effect<
    readonly WorkspaceRuntimeInstance[],
    WorkspaceRuntimeInstanceRepoError
  >;

  /**
   * Launches whose executor started (`pending` with a `resource_id`) and whose launching worker
   * is gone: its launch ownership lapsed, or — a row written before ownership existed — it names
   * no owner and has not changed for `unownedGraceMs`. Nothing else will move them: their build
   * job already succeeded, so no job reaper or redelivery reaches them.
   */
  readonly listStrandedLaunches: (input: {
    readonly unownedGraceMs: number;
  }) => Effect.Effect<readonly WorkspaceRuntimeInstance[], WorkspaceRuntimeInstanceRepoError>;

  /**
   * Adopt one stranded launch as retained: `failed` with `LAUNCH_RETAINED_ERROR_CODE`, the
   * executor's identity kept and ownership cleared — only while it is still stranded (atomic: a
   * worker that renewed its ownership in between, or another sweep that adopted it first, wins
   * and this returns `undefined`).
   */
  readonly adoptStrandedLaunch: (input: {
    readonly runId: string;
    readonly errorMessage: string;
    readonly unownedGraceMs: number;
  }) => Effect.Effect<WorkspaceRuntimeInstance | undefined, WorkspaceRuntimeInstanceRepoError>;

  /**
   * Launches whose worker is gone (ownership lapsed, or — no owner — unchanged for
   * `unownedGraceMs`) BEFORE they recorded an executor: `pending` with no `resource_id`. The
   * executor may still have started (the worker died between creating it and recording it), so
   * the sweep asks the runtimes for it by the run (`RuntimeAdapter.locate`).
   */
  readonly listUnidentifiedStrandedLaunches: (input: {
    readonly unownedGraceMs: number;
  }) => Effect.Effect<readonly WorkspaceRuntimeInstance[], WorkspaceRuntimeInstanceRepoError>;

  /**
   * Record the executor a runtime found for an unidentified stranded launch — only while it is
   * still one (atomic; `undefined` when its worker came back and recorded it, or another sweep
   * did). The row stays `pending` with its lapsed ownership: `adoptStrandedLaunch` adopts it.
   */
  readonly identifyStrandedLaunch: (input: {
    readonly runId: string;
    readonly adapter: RuntimeAdapterId;
    readonly resourceId: string;
    readonly reference: string;
    readonly endpoint?: string;
    readonly controlScope?: string;
    readonly unownedGraceMs: number;
  }) => Effect.Effect<WorkspaceRuntimeInstance | undefined, WorkspaceRuntimeInstanceRepoError>;

  /**
   * End an unidentified stranded launch no runtime knows an executor of, once its ownership has
   * been lapsed for `lostGraceMs` (a creation still in flight when the worker died has landed by
   * then): `failed` with `LAUNCH_LOST_ERROR_CODE`, ownership cleared. Atomic like the adoption.
   */
  readonly failLostLaunch: (input: {
    readonly runId: string;
    readonly errorMessage: string;
    readonly unownedGraceMs: number;
    readonly lostGraceMs: number;
  }) => Effect.Effect<WorkspaceRuntimeInstance | undefined, WorkspaceRuntimeInstanceRepoError>;

  /**
   * Take a launch in progress away from its worker because its runtime's own deadline is near:
   * a `pending` row that names an executor becomes a RETAINED launch (`failed` with
   * `LAUNCH_RETAINED_ERROR_CODE`, identity kept, ownership cleared) whether or not its worker
   * still holds its lease. Atomic: every later write of that worker is fenced on the ownership it
   * no longer has (its renewal answers `false`, its terminal write fails), and its launch stops.
   * `undefined` when the launch settled first (it is no longer `pending`, or names no executor).
   */
  readonly preemptLaunch: (input: {
    readonly runId: string;
    readonly errorMessage: string;
  }) => Effect.Effect<WorkspaceRuntimeInstance | undefined, WorkspaceRuntimeInstanceRepoError>;

  /** Renew `owner`'s launch ownership of a `pending` row; `false` when it is no longer theirs. */
  readonly renewLaunchLease: (input: {
    readonly runId: string;
    readonly owner: string;
    readonly leaseMs: number;
  }) => Effect.Effect<boolean, WorkspaceRuntimeInstanceRepoError>;
}

/**
 * Launches whose worker may be gone: the launch lease, launches kept or stranded, adopting,
 * identifying or failing a stranded one, and taking one from a worker near its deadline.
 */
export class WorkspaceRuntimeLaunchRepo extends Context.Service<
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeLaunchRepoService
>()("@sealant/db/repositories/workspace-runtime-instances/launch/WorkspaceRuntimeLaunchRepo") {}
