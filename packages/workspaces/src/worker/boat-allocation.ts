import type { CredentialCipher } from "@sealant/credentials";
import { BoatRunRepo, type SealantDB } from "@sealant/db";
import { Effect, FiberSet, Layer } from "effect";

import * as BoatGuestBindingLayer from "../runtime/boat/execution/binding/layer.js";
import { BoatGuestBinding } from "../runtime/boat/execution/binding/service.js";
import * as BoatGuestControlLayer from "../runtime/boat/execution/control/layer.js";
import type { BoatGuestControl } from "../runtime/boat/execution/control/service.js";
import * as BoatGuestLaunchLayer from "../runtime/boat/execution/launch/layer.js";
import * as BoatGuestNetworkLayer from "../runtime/boat/execution/network/layer.js";
import {
  BoatGuestTransportService,
  createBoatGuestTransport,
} from "../runtime/boat/execution/transport.js";
import { BoatAllocationProvider } from "../runtime/boat/provider.js";
import type { BoatTunnelCarrier } from "../runtime/boat/tunnel-carrier/service.js";
import * as BoatVmLaunchLayer from "../runtime/boat/vm/launch/layer.js";
import type { BoatVmLaunch } from "../runtime/boat/vm/launch/service.js";
import * as SealantRuntimeLayer from "../sealantd/runtime/layer.js";
import { SealantRuntime } from "../sealantd/runtime/service.js";
import * as BoatReadinessLayer from "./boat-readiness/layer.js";
import { type BoatReadiness } from "./boat-readiness/service.js";
import * as BoatResourcesLayer from "./boat-resources/layer.js";
import { type BoatResources, type BoatResourcesHost } from "./boat-resources/service.js";

/**
 * The authenticated guest transport over Boat's real API and the live control runtime: one per
 * process graph, shared by every piece of a run's execution built on it, so they share one guest
 * access (and its hosted answers) too.
 */
export const boatGuestTransportLayer: Layer.Layer<
  BoatGuestTransportService,
  never,
  BoatAllocationProvider
> = Layer.effect(
  BoatGuestTransportService,
  Effect.gen(function* () {
    const provider = yield* BoatAllocationProvider;
    const runtime = yield* SealantRuntime;
    // The transport is Promise code: its control effects run on this layer's services and
    // observers, as fibers its scope interrupts when it closes.
    return createBoatGuestTransport(provider.api, runtime, yield* FiberSet.makeRuntimePromise());
  }),
).pipe(Layer.provide(SealantRuntimeLayer.layer));

/** A launch's VM through authenticated held bootstrap, over Boat's real API. */
export const boatVmLaunchWorkerLayer: Layer.Layer<
  BoatVmLaunch,
  never,
  SealantDB | CredentialCipher | BoatAllocationProvider
> = BoatVmLaunchLayer.layer.pipe(Layer.provide(boatGuestTransportLayer));

/** A run's resource network on its guest, for the resource owner, over Boat's real API. */
export const boatResourcesWorkerLayer: Layer.Layer<
  BoatResources,
  never,
  SealantDB | CredentialCipher | BoatAllocationProvider | BoatResourcesHost | BoatTunnelCarrier
> = BoatResourcesLayer.layer.pipe(
  Layer.provide(BoatGuestNetworkLayer.layer),
  Layer.provide(boatGuestTransportLayer),
);

/** Launch readiness, run by the Boat adapter's launch. No sweep invokes it. */
export const boatReadinessWorkerLayer: Layer.Layer<
  BoatReadiness,
  never,
  SealantDB | CredentialCipher | BoatAllocationProvider | BoatResourcesHost | BoatTunnelCarrier
> = BoatReadinessLayer.layer.pipe(
  Layer.provide(Layer.merge(boatResourcesWorkerLayer, BoatGuestLaunchLayer.layer)),
  Layer.provide(boatGuestTransportLayer),
);

/** Capture control over a launched run's daemon, its daemon read and its recovery. */
export const boatGuestControlWorkerLayer: Layer.Layer<
  BoatGuestControl,
  never,
  SealantDB | CredentialCipher | BoatAllocationProvider
> = BoatGuestControlLayer.layer.pipe(Layer.provide(boatGuestTransportLayer));

/** The bind exchange's bearers, for the check at worker start. */
export const boatGuestBindingWorkerLayer: Layer.Layer<
  BoatGuestBinding,
  never,
  SealantDB | CredentialCipher | BoatAllocationProvider
> = BoatGuestBindingLayer.layer.pipe(Layer.provide(boatGuestTransportLayer));

/**
 * At worker start: opens the sealed bearer of every run of the deployment that still has one and
 * whose VM Boat may still have, once, under the context it was sealed in. Nothing is asked of Boat
 * or of a VM. A bearer that does not open (another credential key, a row whose target no longer
 * matches what it was sealed under) leaves its session undrainable: its FINAL cannot be asked for,
 * so its VM is kept and paid for until the bearer opens again or its owner discards it. Each one
 * is said at error level, by run; none stops the worker, and a run that could not be read counts
 * as one that does not open.
 */
export const verifyBoatBearers = (
  deploymentId: string,
): Effect.Effect<
  { readonly checked: number; readonly unopened: readonly string[] },
  never,
  BoatRunRepo | BoatGuestBinding
> =>
  Effect.gen(function* () {
    const runs = yield* BoatRunRepo;
    const binding = yield* BoatGuestBinding;
    const unopened: string[] = [];
    let checked = 0;
    let after: string | undefined;
    do {
      const ids: readonly string[] = yield* runs
        .listBearing({ deploymentId, limit: 100, ...(after === undefined ? {} : { after }) })
        .pipe(
          Effect.catch((error) =>
            Effect.logError(
              `Boat bearers: the runs holding a sealed bearer could not be listed (${error.code}); none was checked past run ${after ?? "(the first)"}.`,
            ).pipe(Effect.as([])),
          ),
        );
      for (const id of ids) {
        checked += 1;
        yield* binding.verifyBearer(id).pipe(
          Effect.catch((error) => {
            unopened.push(id);
            return Effect.logError(
              `Boat bearers · run ${id}: its sealed control bearer does not open (${"code" in error ? error.code : "cipher-unavailable"}). Its daemon cannot be reached, so its final capture cannot be drained: its VM is kept until the bearer opens again or its owner discards the session.`,
            );
          }),
        );
      }
      after = ids.length === 100 ? ids.at(-1) : undefined;
    } while (after !== undefined);
    return { checked, unopened };
  });
