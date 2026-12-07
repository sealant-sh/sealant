import {
  ComputeNodeTunnelsRepo,
  ResourceDomainRepo,
  ResourceInstanceRepo,
  ResourceLinkRepo,
  ResourceNetworkRepo,
  type ResourceWorkspaceLink,
} from "@sealant/db";
import { makeResourceReconciler, ResourceTickError } from "@sealant/workspaces";
import { Effect, Layer, Option, type Scope } from "effect";

import { WorkerCredentialCipher, WorkerSettings } from "../../../settings/service.js";
import { BoatRunSweeps } from "../../boat/run-sweeps/service.js";
import * as ResourceHostModule from "../../resource-host/layer.js";
import { ResourceHost } from "../../resource-host/service.js";
import { WorkspaceResources, type WorkspaceResourceReconciler } from "./service.js";

export const make: Effect.Effect<
  Option.Option<WorkspaceResourceReconciler>,
  never,
  | ResourceHost
  | ResourceInstanceRepo
  | ResourceLinkRepo
  | ResourceNetworkRepo
  | ResourceDomainRepo
  | ComputeNodeTunnelsRepo
  | BoatRunSweeps
  | Scope.Scope
> = Effect.gen(function* () {
  const resourceHost = Option.getOrUndefined(yield* ResourceHost);
  if (resourceHost === undefined) return Option.none();
  const links = yield* ResourceLinkRepo;
  const tunnels = yield* ComputeNodeTunnelsRepo;
  // Boat runs of every account AND active paired-node tunnels reach resources through this
  // worker's gateways, so both count as live reach in the idle-stop reconciler.
  const boatReach = Option.getOrUndefined(yield* BoatRunSweeps)?.reach;
  const pairedNodeReach: Effect.Effect<readonly ResourceWorkspaceLink[], ResourceTickError> =
    Effect.gen(function* () {
      const activeTunnels = yield* tunnels
        .listAllActive()
        .pipe(
          Effect.mapError(
            (error) => new ResourceTickError({ message: error.message, cause: error }),
          ),
        );
      const reached: Array<ResourceWorkspaceLink> = [];
      for (const tunnel of activeTunnels) {
        const link = yield* links
          .linkOfRun(tunnel.runId)
          .pipe(
            Effect.mapError(
              (error) => new ResourceTickError({ message: error.message, cause: error }),
            ),
          );
        if (link !== undefined) {
          reached.push(link);
        }
      }
      return reached;
    });

  const externalReach: Effect.Effect<readonly ResourceWorkspaceLink[], ResourceTickError> =
    boatReach === undefined
      ? pairedNodeReach
      : Effect.gen(function* () {
          const boat = yield* boatReach().pipe(
            Effect.mapError(
              (error) => new ResourceTickError({ message: error.message, cause: error }),
            ),
          );
          const paired = yield* pairedNodeReach;
          return [...boat, ...paired];
        });

  return Option.some(
    makeResourceReconciler({
      repo: yield* ResourceInstanceRepo,
      links,
      network: yield* ResourceNetworkRepo,
      budgets: yield* ResourceDomainRepo,
      runtime: resourceHost.runtime,
      externalReach,
    }),
  );
});

/** Open on the worker's resource host. */
export const layerNoDeps: Layer.Layer<
  WorkspaceResources,
  never,
  | ResourceHost
  | ResourceInstanceRepo
  | ResourceLinkRepo
  | ResourceNetworkRepo
  | ResourceDomainRepo
  | ComputeNodeTunnelsRepo
  | BoatRunSweeps
> = Layer.effect(WorkspaceResources, make);

/** Over the worker's resource host, the one Boat provides too. */
export const layer: Layer.Layer<
  WorkspaceResources,
  never,
  | WorkerSettings
  | WorkerCredentialCipher
  | ResourceInstanceRepo
  | ResourceLinkRepo
  | ResourceNetworkRepo
  | ResourceDomainRepo
  | ComputeNodeTunnelsRepo
  | BoatRunSweeps
> = layerNoDeps.pipe(Layer.provide(ResourceHostModule.layer));
