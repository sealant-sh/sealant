import { Context, type Effect } from "effect";

import type {
  ResourceInstanceRepoError,
  ResourceWorkspaceLink,
  LinkedExecutor,
  ResourceWorkspaceLinkOutcome,
} from "../shared.js";

export interface ResourceLinkRepoService {
  /**
   * Link a workspace to a domain under a worktree key. Linking again, with this key or another,
   * answers the link as it is after; a workspace linked to another domain is refused.
   */
  readonly link: (
    link: ResourceWorkspaceLink,
  ) => Effect.Effect<ResourceWorkspaceLinkOutcome, ResourceInstanceRepoError>;

  readonly unlink: (workspaceId: string) => Effect.Effect<void, ResourceInstanceRepoError>;

  readonly links: (
    resourceDomainId: string,
  ) => Effect.Effect<ReadonlyArray<ResourceWorkspaceLink>, ResourceInstanceRepoError>;

  /** The link of the workspace a run belongs to, if it has one. */
  readonly linkOfRun: (
    runId: string,
  ) => Effect.Effect<ResourceWorkspaceLink | undefined, ResourceInstanceRepoError>;

  /**
   * The Docker executors of linked workspaces that are live (launching or ready, not finished),
   * of one domain or, without one, of every domain.
   */
  readonly linkedExecutors: (
    resourceDomainId?: string,
  ) => Effect.Effect<ReadonlyArray<LinkedExecutor>, ResourceInstanceRepoError>;

  /**
   * The live Boat runs of a workspace (launching or ready, no stop requested), by run id. A Boat
   * run reaches resources through a gateway only the worker configures, so these are the runs a
   * link change is not applied to until the worker hears of it.
   */
  readonly liveBoatRuns: (
    workspaceId: string,
  ) => Effect.Effect<ReadonlyArray<string>, ResourceInstanceRepoError>;
}

/**
 * Which workspaces reach which resource instances: a link made and removed, and the runs and
 * executors that reach an instance.
 */
export class ResourceLinkRepo extends Context.Service<ResourceLinkRepo, ResourceLinkRepoService>()(
  "@sealant/db/repositories/resource-instances/link/ResourceLinkRepo",
) {}
