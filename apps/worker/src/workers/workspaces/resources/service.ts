import type { makeResourceReconciler } from "@sealant/workspaces";
import { Context, type Option } from "effect";

/**
 * Resource instances (Mend ADR 0019) on this worker's resource host: the reconciler the Docker
 * adapter tells about every executor it launches and removes, and that a sweep keeps at their rows.
 */
export type WorkspaceResourceReconciler = ReturnType<typeof makeResourceReconciler>;

/** None on a worker with no resource host. */
export class WorkspaceResources extends Context.Service<
  WorkspaceResources,
  Option.Option<WorkspaceResourceReconciler>
>()("@sealant/worker/workers/workspaces/resources/WorkspaceResources") {}
