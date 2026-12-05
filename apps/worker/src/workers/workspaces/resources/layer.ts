import {
  ResourceDomainRepo,
  ResourceInstanceRepo,
  ResourceLinkRepo,
  ResourceNetworkRepo,
} from "@sealant/db";
import { makeResourceReconciler } from "@sealant/workspaces";
import { Effect, FiberSet, Layer, Option, type Scope } from "effect";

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
  | BoatRunSweeps
  | Scope.Scope
> = Effect.gen(function* () {
  const resourceHost = Option.getOrUndefined(yield* ResourceHost);
  if (resourceHost === undefined) return Option.none();
  // Boat runs of every account reach them through this worker's gateway too.
  const reach = Option.getOrUndefined(yield* BoatRunSweeps)?.reach;
  return Option.some(
    makeResourceReconciler({
      repo: yield* ResourceInstanceRepo,
      links: yield* ResourceLinkRepo,
      network: yield* ResourceNetworkRepo,
      budgets: yield* ResourceDomainRepo,
      runtime: resourceHost.runtime,
      externalReach: async () => (reach === undefined ? [] : reach()),
      // The reconciler is Promise code: its repository calls run on this graph's services and
      // observers, as fibers this layer's scope interrupts when it closes.
      run: yield* FiberSet.makeRuntimePromise(),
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
  | BoatRunSweeps
> = layerNoDeps.pipe(Layer.provide(ResourceHostModule.layer));
