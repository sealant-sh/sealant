import { parseSubnetPool, type ResourceNetworkRepoService, type SubnetPool } from "@sealant/db";
import { type Context, Effect } from "effect";

import { hostBridge } from "../host-bridge.js";
import {
  type DockerWorkspaceSubnets,
  WorkspaceSubnetError,
} from "../runtime/docker-runtime-adapter.js";
import type { ResourceSubnets } from "./docker-resource-runtime.js";

/** A reach network holds an executor and its instances; an egress network one instance. */
const REACH_PREFIX = 27;
const EGRESS_PREFIX = 28;

export interface ResourceSubnetPools {
  readonly reach: SubnetPool;
  readonly egress: SubnetPool;
}

/** The configured ranges (`SEALANT_RESOURCE_*_SUBNETS`), carved; throws on a range that is not one. */
export const resourceSubnetPools = (ranges: {
  readonly reach: string;
  readonly egress: string;
}): ResourceSubnetPools => ({
  reach: parseSubnetPool(ranges.reach, REACH_PREFIX),
  egress: parseSubnetPool(ranges.egress, EGRESS_PREFIX),
});

/**
 * The resource runtimes' subnets, held in sealant's table by the repository. The runtimes are
 * Promise code over the `docker` CLI, so the reads run on their owner's context (`hostBridge`).
 */
export const repositorySubnets = (
  repo: ResourceNetworkRepoService,
  pools: ResourceSubnetPools,
  context: Context.Context<never>,
): ResourceSubnets => {
  const run = hostBridge(context);
  return {
    allocate: async ({ name, kind, owner }) => {
      const allocation = await run(
        repo.allocateNetwork({
          name,
          kind,
          owner,
          pool: pools[kind === "caller" ? "reach" : kind],
        }),
      );
      if (allocation.kind === "pool-exhausted") {
        throw new Error(
          `Every ${kind} subnet of SEALANT_RESOURCE_${kind.toUpperCase()}_SUBNETS is in use: widen the range.`,
        );
      }
      return allocation.subnet;
    },
    release: (name) => run(repo.releaseNetwork(name)),
  };
};

const subnetFailure = (cause: { readonly message: string }) =>
  new WorkspaceSubnetError({ message: cause.message, cause });

/**
 * The subnets of Docker workspaces' own egress networks (`SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS`),
 * held in the same table as the resource networks, so no two of any kind overlap.
 */
export const workspaceEgressSubnets = (
  repo: ResourceNetworkRepoService,
  pool: SubnetPool,
): DockerWorkspaceSubnets => ({
  allocate: ({ name, owner }) =>
    repo.allocateNetwork({ name, kind: "workspace", owner, pool }).pipe(
      Effect.mapError(subnetFailure),
      Effect.flatMap((allocation) =>
        allocation.kind === "pool-exhausted"
          ? Effect.fail(
              new WorkspaceSubnetError({
                message:
                  "Every workspace subnet of SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS is in use: widen the range.",
              }),
            )
          : Effect.succeed(allocation.subnet),
      ),
    ),
  release: (name) => repo.releaseNetwork(name).pipe(Effect.asVoid, Effect.mapError(subnetFailure)),
});
