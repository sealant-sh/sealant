import { Context, type Effect } from "effect";

import type { ResourceNetworkKind } from "../../../schema.js";
import type { ResourceInstanceRepoError, SubnetPool, NetworkAllocation } from "../shared.js";

export interface ResourceNetworkRepoService {
  /**
   * The network's subnet: the one it holds, or the lowest free one of the pool. Concurrent
   * allocations get distinct subnets (the unique subnet decides the race).
   */
  readonly allocateNetwork: (input: {
    readonly name: string;
    readonly kind: ResourceNetworkKind;
    readonly owner: string;
    readonly pool: SubnetPool;
  }) => Effect.Effect<NetworkAllocation, ResourceInstanceRepoError>;

  readonly releaseNetwork: (name: string) => Effect.Effect<void, ResourceInstanceRepoError>;

  readonly networks: (
    kind: ResourceNetworkKind,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly name: string; readonly owner: string; readonly subnet: string }>,
    ResourceInstanceRepoError
  >;
}

/**
 * The subnets a resource domain's instances run in: one allocated from the pool, released, and
 * the ones held.
 */
export class ResourceNetworkRepo extends Context.Service<
  ResourceNetworkRepo,
  ResourceNetworkRepoService
>()("@sealant/db/repositories/resource-instances/network/ResourceNetworkRepo") {}
