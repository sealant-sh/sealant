/**
 * Each Boat account's owners and image catalogs on this worker, by account: built when something
 * first needs them, shared while used, and released once idle and at shutdown.
 */
import type { CredentialCipher } from "@sealant/credentials";
import type { SealantDB } from "@sealant/db";
import {
  BoatNativeCatalogLayer,
  BoatNativeCatalogTarget,
  BoatRemovalProvider,
  BoatResourcesHost,
  BoatVmPresenceLayer,
  BoatVmReconcilerLayer,
  boatGuestBindingWorkerLayer,
  boatGuestControlWorkerLayer,
  boatReadinessWorkerLayer,
  boatResourcesWorkerLayer,
  boatVmLaunchWorkerLayer,
  type BoatAccountId,
  type BoatAccountProvider,
  type BoatTunnelCarrier,
  type EffectRunner,
  BoatConvergenceLayer,
  BoatControlMaterialLayer,
  BoatRemovalLayer,
} from "@sealant/workspaces";
import { Effect, Layer, LayerMap } from "effect";

import { BoatAccounts, type BoatAccountsService } from "./accounts/service.js";
import {
  BOAT_OWNERS_IDLE,
  BoatOwnersUnavailable,
  accountOfKey,
  accountValues,
  type AssemblyServices,
  type StackServices,
} from "./shared.js";

/** The account's provider; an account unknown or removed has no owners. */
export const providerOf = (accounts: BoatAccountsService, accountId: BoatAccountId) =>
  Effect.tryPromise({
    try: () => accounts.directory.provider(accountId),
    catch: (cause) =>
      new BoatOwnersUnavailable({
        message: "The Boat account could not be read.",
        cause,
      }),
  }).pipe(
    Effect.flatMap((provider) =>
      provider === undefined
        ? Effect.fail(
            new BoatOwnersUnavailable({
              message: "The Boat account is unknown.",
            }),
          )
        : Effect.succeed(provider),
    ),
  );

/**
 * One account's Boat owners, on its client and deployment label: a run is created under one
 * account and every later call for it uses that account's key. On a worker with the Boat key alone
 * only the sweep of unresolved creates is used.
 */
const ownersLayer = (
  accounts: BoatAccountsService,
  provider: BoatAccountProvider,
): Layer.Layer<StackServices, never, SealantDB | CredentialCipher | BoatTunnelCarrier> => {
  const Host = Layer.succeed(BoatResourcesHost, {
    deploymentId: provider.deploymentId,
    ...(accounts.gateway === undefined ? {} : { gateway: accounts.gateway }),
  });
  return Layer.mergeAll(
    boatVmLaunchWorkerLayer,
    // The VM's presence, read by the adapter and the removal; the sweep of unresolved creates.
    BoatVmPresenceLayer.layer,
    BoatVmReconcilerLayer.layer,
    boatResourcesWorkerLayer,
    boatReadinessWorkerLayer,
    // What stays Boat's own: the no-VM cases, the cleanup after absence, the nudge.
    BoatConvergenceLayer.layer,
    // The adapter's `stop`: the one deletion. Presence is read by the VM's presence above.
    BoatRemovalLayer.layer,
    boatGuestControlWorkerLayer,
    // The sealed bearers' check at worker start.
    boatGuestBindingWorkerLayer,
    BoatControlMaterialLayer.layer,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        accountValues(provider),
        Host,
        Layer.succeed(BoatRemovalProvider, { api: provider.api }),
      ),
    ),
  );
};

/**
 * Each Boat account's owners on this worker, by account: built when something first needs them
 * (a launch, a sweep of the account's runs), never at start for an account that has none, shared
 * by every call while any uses them, and released once idle for {@link BOAT_OWNERS_IDLE} and at
 * shutdown.
 */
export class BoatAccountOwners extends LayerMap.Service<BoatAccountOwners>()(
  "@sealant/worker/workers/boat/owners/BoatAccountOwners",
  {
    // Fresh: the map builds every key in one memo map, where the owners' shared layers (the VM
    // owner, the sealed execution) would be built once, on the first account's provider, and
    // handed to every other account. Each account's owners are a graph of their own.
    lookup: (key: string) =>
      Layer.fresh(
        Layer.unwrap(
          Effect.gen(function* () {
            const accounts = yield* BoatAccounts;
            return ownersLayer(accounts, yield* providerOf(accounts, accountOfKey(key)));
          }),
        ),
      ),
    idleTimeToLive: BOAT_OWNERS_IDLE,
  },
) {}

/**
 * The image catalog of one account's images in one wallet: its builder's client names that wallet
 * on every request, so it builds, verifies and removes only images recorded there.
 */
const catalogLayer = (accounts: BoatAccountsService, key: string) =>
  Effect.gen(function* () {
    const split = key.indexOf("\u0000");
    const accountId = accountOfKey(key.slice(0, split));
    const wallet = key.slice(split + 1) === "" ? null : key.slice(split + 1);
    const provider = yield* providerOf(accounts, accountId);
    const journals = accounts.journalDirectory(accountId);
    const owner = provider.builderOwner;
    if (!accounts.launches || journals === undefined || owner === undefined)
      return yield* new BoatOwnersUnavailable({
        message: "This worker builds no images for the account.",
      });
    const api = accounts.walletClient(accountId, wallet);
    if (api === undefined)
      return yield* new BoatOwnersUnavailable({
        message: "The account's key cannot be opened.",
      });
    const builder = yield* Effect.tryPromise({
      try: () => accounts.makeBuilder({ api, journalDirectory: journals, owner }),
      catch: (cause) =>
        new BoatOwnersUnavailable({
          message: "The account's image builder is unavailable.",
          cause,
        }),
    });
    // Fresh already: the catalogs map builds each key with `Layer.fresh`.
    return BoatNativeCatalogLayer.layer.pipe(
      Layer.provide(
        Layer.succeed(BoatNativeCatalogTarget, {
          deploymentId: provider.deploymentId,
          builder,
          wallet,
        }),
      ),
    );
  });

/**
 * Each account's image catalogs on this worker, by account and wallet: built on first use (a
 * stored account builds its images in its own Boat account on its first launch, never before),
 * shared while used, released once idle for {@link BOAT_OWNERS_IDLE} and at shutdown. One that
 * fails to build is tried again by the next caller.
 */
export class BoatImageCatalogs extends LayerMap.Service<BoatImageCatalogs>()(
  "@sealant/worker/workers/boat/owners/BoatImageCatalogs",
  {
    // Fresh, as each account's owners are: a catalog's repository is its own, released with it.
    lookup: (key: string) =>
      Layer.fresh(
        Layer.unwrap(Effect.flatMap(BoatAccounts, (accounts) => catalogLayer(accounts, key))),
      ),
    idleTimeToLive: BOAT_OWNERS_IDLE,
  },
) {}

/**
 * An account's owners, from {@link BoatAccountOwners}. A build that failed (its account could not
 * be read for a moment) is forgotten at once, so the next call builds them again rather than meet
 * the same failure until it idles out.
 */
export const accountOwners = (key: string) =>
  BoatAccountOwners.get(key).pipe(Layer.tapError(() => BoatAccountOwners.invalidate(key)));

/**
 * One account's catalog of one wallet, from {@link BoatImageCatalogs}, and the next call builds it
 * again after a build that failed (a builder whose runtime bundle could not be loaded yet).
 */
export const imageCatalog = (key: string) =>
  BoatImageCatalogs.get(key).pipe(Layer.tapError(() => BoatImageCatalogs.invalidate(key)));

/** What every piece of the worker's Boat runs its reads, sweeps and adapter calls on. */
export type AssemblyContext = AssemblyServices | BoatAccountOwners | BoatImageCatalogs;

/** Runs one effect on the assembly's services: the bridge for the Promise-shaped callers. */
export type RunAssembly = EffectRunner<AssemblyContext>;
