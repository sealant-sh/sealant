import { Context, type Effect } from "effect";

import type {
  WorkspaceRuntimeInstance,
  WorkspaceRuntimeInstanceStopReason,
} from "../../../schema.js";
import type {
  UpsertWorkspaceRuntimeInstanceInput,
  WorkspaceRuntimeInstanceRepoError,
  MarkWorkspaceRuntimeInstanceStoppedInput,
  MarkWorkspaceRuntimeInstanceExitedInput,
} from "../shared.js";

export interface WorkspaceRuntimeInstanceRepoService {
  readonly upsertRuntimeInstance: (
    input: UpsertWorkspaceRuntimeInstanceInput,
  ) => Effect.Effect<WorkspaceRuntimeInstance, WorkspaceRuntimeInstanceRepoError>;

  /**
   * Terminal write for a runtime that ended on its own: `ready` becomes `failed` with
   * `RUNTIME_EXITED_ERROR_CODE` and the observed detail. Fenced: only a `ready` instance on the
   * observed resource with no stop under way (`markStopRequested`) changes, so a stop — settled
   * or in progress — or a relaunch that replaced the resource wins, and the call returns
   * `undefined`.
   */
  readonly markExited: (
    input: MarkWorkspaceRuntimeInstanceExitedInput,
  ) => Effect.Effect<WorkspaceRuntimeInstance | undefined, WorkspaceRuntimeInstanceRepoError>;

  /**
   * A stop is under way: record its reason while the runtime is still up, before the runtime is
   * asked to go. From here an exit the runtime reports is the planned stop completing, never a
   * crash — `markExited` is fenced on it. Only a row not yet stopped and with no reason changes.
   */
  readonly markStopRequested: (input: {
    readonly runId: string;
    readonly stopReason: WorkspaceRuntimeInstanceStopReason;
  }) => Effect.Effect<void, WorkspaceRuntimeInstanceRepoError>;

  /**
   * Terminal stop write. Idempotent: an already-stopped instance is returned unchanged (the first
   * stopReason wins), so a user stop racing the TTL reaper records exactly one outcome.
   */
  readonly markStopped: (
    input: MarkWorkspaceRuntimeInstanceStoppedInput,
  ) => Effect.Effect<WorkspaceRuntimeInstance, WorkspaceRuntimeInstanceRepoError>;

  /**
   * The runtime confirmed nothing of the executor is left (`removed_at`): its removal returned.
   * Fenced on the resource the removal was made on, like `markExited`: a launch that replaced the
   * resource under the same run is never stamped. Idempotent (the first instant stands).
   */
  readonly markRemoved: (input: {
    readonly runId: string;
    readonly resourceId: string;
  }) => Effect.Effect<void, WorkspaceRuntimeInstanceRepoError>;

  readonly getRuntimeInstanceByRunId: (
    runId: string,
  ) => Effect.Effect<WorkspaceRuntimeInstance | undefined, WorkspaceRuntimeInstanceRepoError>;

  readonly listRuntimeInstancesByRunIds: (
    runIds: readonly string[],
  ) => Effect.Effect<
    ReadonlyMap<string, WorkspaceRuntimeInstance>,
    WorkspaceRuntimeInstanceRepoError
  >;

  /**
   * All runtime instances currently `ready` (control channel accepting) on any adapter. Consumers
   * derive a transport target per row (`sealantTargetForRuntimeInstance`) and skip what they can't
   * reach.
   */
  readonly listRunningInstances: () => Effect.Effect<
    readonly WorkspaceRuntimeInstance[],
    WorkspaceRuntimeInstanceRepoError
  >;

  /**
   * A claim of the run's executor is about to be asked for (`capture.replan`): `capture_claimed_at`
   * is set, the first instant standing. Written before the claim is sent, so a claim whose outcome
   * is unknown still counts. A run with no runtime row changes nothing.
   */
  readonly markCaptureClaimed: (input: {
    readonly runId: string;
  }) => Effect.Effect<void, WorkspaceRuntimeInstanceRepoError>;
}

/**
 * A run's runtime instance: written as it launches, read by run, and ended by exit, stop or
 * removal.
 */
export class WorkspaceRuntimeInstanceRepo extends Context.Service<
  WorkspaceRuntimeInstanceRepo,
  WorkspaceRuntimeInstanceRepoService
>()("@sealant/db/repositories/workspace-runtime-instances/instance/WorkspaceRuntimeInstanceRepo") {}
