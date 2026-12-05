import type { ResourceNetworkRepo } from "@sealant/db";
/**
 * The worker's Boat on its layer graph. The pieces live under `boat/`: the settings
 * (`accounts/`), each account's owners and catalogs (`owners.ts`), the stacks over them
 * (`stacks/`), and what the rest of the worker yields: the launching (`launching/`), the sweeps
 * of every account's runs (`run-sweeps/`), the wallet passes (`wallets/`), the account removals
 * (`removals/`), image retention (`image-reaper/`) and the key checks (`key-checks/`).
 */
import {
  daemonSentryConfigFromEnv,
  BoatTunnelCarrierLayer,
  type BoatTunnelCarrier,
  type SealantRuntime,
} from "@sealant/workspaces";
import { type Config, Context, Effect, Layer, Option } from "effect";

import { WorkerSettings } from "../settings/service.js";
import { makeBoatAccounts } from "./boat/accounts/layer.js";
import { BoatAccounts } from "./boat/accounts/service.js";
import * as BoatImageReaperLayer from "./boat/image-reaper/layer.js";
import { BoatImageReaper } from "./boat/image-reaper/service.js";
import { BoatAssemblyInputs } from "./boat/inputs.js";
import * as BoatKeyChecksLayer from "./boat/key-checks/layer.js";
import { BoatKeyChecks } from "./boat/key-checks/service.js";
import * as BoatLaunchingLayer from "./boat/launching/layer.js";
import { BoatLaunching } from "./boat/launching/service.js";
import { BoatAccountOwners, BoatImageCatalogs } from "./boat/owners.js";
import * as BoatAccountRemovalsLayer from "./boat/removals/layer.js";
import { BoatAccountRemovals } from "./boat/removals/service.js";
import * as BoatRunSweepsLayer from "./boat/run-sweeps/layer.js";
import { BoatRunSweeps } from "./boat/run-sweeps/service.js";
import {
  AssemblyRepos,
  type AssemblyServices,
  type BoatAssemblyError,
  type BoatAssemblyRequirements,
} from "./boat/shared.js";
import * as BoatStacksLayer from "./boat/stacks/layer.js";
import * as BoatWalletResolverLayer from "./boat/wallets/layer.js";
import { BoatWalletResolver } from "./boat/wallets/service.js";
import * as ResourceHostModule from "./resource-host/layer.js";
import { ResourceHost } from "./resource-host/service.js";

/** What the rest of the worker yields of its Boat, each `none` where Boat is off for it. */
export type BoatWorkerServices =
  | BoatLaunching
  | BoatRunSweeps
  | BoatWalletResolver
  | BoatAccountRemovals
  | BoatImageReaper
  | BoatKeyChecks;

/** Boat off for this worker: every piece is `none`. */
const BoatOff: Layer.Layer<BoatWorkerServices> = Layer.succeedContext(
  Context.make(BoatLaunching, Option.none()).pipe(
    Context.add(BoatRunSweeps, Option.none()),
    Context.add(BoatWalletResolver, Option.none()),
    Context.add(BoatAccountRemovals, Option.none()),
    Context.add(BoatImageReaper, Option.none()),
    Context.add(BoatKeyChecks, Option.none()),
  ),
);

/**
 * What this worker runs for Boat: its settings resolved once (`boat/accounts/`), then the pieces
 * over them, each `none` where Boat is off for the worker.
 *
 * Everything it uses is built in the worker's layer graph, over the worker's own database, cipher
 * and observers: the repositories it reads, the tunnel carrier, and each account's Boat owners and
 * image catalogs, which the keyed maps above build on demand and release when idle. The graph
 * releases them after every consumer and sweep that reaches Boat has stopped: the maps (every
 * account's owners and catalogs), then the tunnel carrier.
 *
 * Every Boat account of the install (the default one, from the env key, and each stored one) gets
 * its own copy of the Boat owners: a run is created under one account and every later call for it
 * uses that account's key.
 *
 * - With the state directory (`SEALANT_BOAT_STATE_DIRECTORY`) it serves Boat workspaces, in the
 *   install's own account where it has the env key and in every stored account: the adapter is
 *   registered, and its stops go through the shared stop path as every runtime's do, with a
 *   resource gateway or without one. The resource gateway is optional. With it, Boat workspaces of
 *   every account reach project resources through gateways on this worker's Docker host: the
 *   tunnel is carried over the VM's hosted HTTPS route, which each account's own key opens. Without
 *   it, Boat needs no Docker host: the worker serves workspaces created never to be linked to
 *   resources (`runtime.resources: "none"`) and refuses any other Boat workspace before its build
 *   (`gateway-unavailable`).
 * - With the gateway and no builder it launches nothing and owns Boat's sweeps for its gateway.
 * - With the Boat key alone it resolves its runs' creates (the VM sweep) and nothing else.
 */
const BoatOn = Layer.mergeAll(
  BoatLaunchingLayer.layer,
  BoatRunSweepsLayer.layer,
  BoatWalletResolverLayer.layer,
  BoatAccountRemovalsLayer.layer,
  BoatImageReaperLayer.layer,
  BoatKeyChecksLayer.layer,
).pipe(
  Layer.provide(BoatStacksLayer.layer),
  Layer.provide(Layer.mergeAll(BoatAccountOwners.layer, BoatImageCatalogs.layer)),
);

/** What the pieces run on, once their settings are given. */
type BoatOnServices = AssemblyServices | BoatTunnelCarrier | BoatAssemblyInputs | SealantRuntime;

/**
 * The repositories the assembly reads itself and the tunnel carrier every account's owners share
 * (one carrier per run in this process; it opens nothing until a run with a tunnel asks), over the
 * worker's pool. Released after everything above them.
 */
const BoatInfrastructure = Layer.mergeAll(AssemblyRepos, BoatTunnelCarrierLayer.layer);

/**
 * Boat on a worker's graph from its {@link BoatAssemblyInputs}: its settings read once, then the
 * pieces over the maps of each account's owners and catalogs. What depends on Boat (the
 * workspace assembly, and so every consumer and sweep) is released first; the maps release every
 * account's owners and catalogs, then the tunnel carrier and the repositories go, and the database
 * and observers only after.
 */
export const layerNoDeps: Layer.Layer<
  BoatWorkerServices,
  BoatAssemblyError | Config.ConfigError,
  BoatAssemblyRequirements | BoatAssemblyInputs
> = Layer.unwrap(
  Effect.gen(function* () {
    const input = yield* BoatAssemblyInputs;
    const settings = yield* makeBoatAccounts(input);
    return Option.match(settings, {
      onNone: (): Layer.Layer<BoatWorkerServices, never, BoatOnServices> => BoatOff,
      onSome: (accounts): Layer.Layer<BoatWorkerServices, never, BoatOnServices> =>
        BoatOn.pipe(Layer.provide(Layer.succeed(BoatAccounts, accounts))),
    });
  }),
).pipe(Layer.provide(BoatInfrastructure));

/** The production inputs: the worker's settings, its resource host and its daemons' telemetry. */
const WorkerInputs: Layer.Layer<BoatAssemblyInputs, never, WorkerSettings | ResourceHost> =
  Layer.effect(
    BoatAssemblyInputs,
    Effect.gen(function* () {
      const env = yield* WorkerSettings;
      const docker = Option.getOrUndefined(yield* ResourceHost);
      const daemonTelemetry = daemonSentryConfigFromEnv(env);
      return {
        env,
        docker,
        ...(daemonTelemetry === undefined ? {} : { daemonTelemetry }),
      };
    }),
  );

/**
 * Boat on the worker's graph, from the worker's settings and its resource host, the one the
 * workspace assembly provides too.
 */
export const layer: Layer.Layer<
  BoatWorkerServices,
  BoatAssemblyError | Config.ConfigError,
  WorkerSettings | ResourceNetworkRepo | BoatAssemblyRequirements
> = layerNoDeps.pipe(Layer.provide(WorkerInputs), Layer.provide(ResourceHostModule.layer));
