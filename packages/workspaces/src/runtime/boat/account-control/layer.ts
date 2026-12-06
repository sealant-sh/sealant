import { CredentialCipher } from "@sealant/credentials";
import {
  BoatAccountRemovalRepoLayer,
  type BoatAccountStoreError,
  BoatAccountRepoLayer,
  type BoatInstallRepo,
  BoatInstallRepoLayer,
  BoatObjectWalletRepoLayer,
  BoatRunRepo,
  BoatRunRepoLayer,
  BoatWalletRepoLayer,
  type SealantDB,
} from "@sealant/db";
import { captureServices } from "@sealant/observability";
import { Context, type Duration, Effect, Layer, LayerMap, type Scope } from "effect";

import { boatAccountControl } from "../account-router.js";
import {
  BoatAccountDirectory,
  installBoatApi,
  type BoatAccountId,
  type BoatAccountProvider,
  type BoatAccountRepos,
} from "../accounts.js";
import * as BoatControlMaterialLayer from "../control-material/layer.js";
import { BoatControlMaterial, BoatRunControl } from "../control-material/service.js";
import { readBoatInstallNames } from "../provider-env.js";
import { BoatAllocationProvider } from "../provider.js";
import { BoatRunControlSettings } from "./service.js";

/**
 * How long an account's control is kept after its last connection. Its hosted cookie is reused
 * for a minute (SLNT-1410), so a control idle for longer has nothing left worth keeping; an
 * account that was removed stops holding one.
 */
const ACCOUNT_IDLE_TTL = "30 minutes";

/** Logged at debug level when an account's control is released, idle or with the layer. */
export const BOAT_ACCOUNT_CONTROL_RELEASED = "Boat account control released";

/** One account's control, or none for an account the directory does not know (any longer). */
class AccountControl extends Context.Service<
  AccountControl,
  { readonly control: BoatControlMaterial["Service"] | undefined }
>()("@sealant/workspaces/runtime/boat/account-control/AccountControl") {}

/**
 * Each account's control, kept in a `LayerMap` by account, and the lookup that holds one for the
 * caller's scope. `material` is the one-account assembly over the account's provider; an account
 * with no provider (unknown, or removed) has no control.
 *
 * Every key is built `Layer.fresh`: `LayerMap.make` builds all its keys in one memo map, so the
 * `material` layer (one value shared by every key) would be built once, over the first account's
 * provider, and handed to every account looked up while that one is resident: the second account
 * would open its runs with the first one's deployment and Boat client. The worker's
 * `BoatAccountOwners` guards the same trap.
 */
export const accountControls = <E, R, RM>(options: {
  readonly providerOf: (
    accountId: BoatAccountId,
  ) => Effect.Effect<BoatAccountProvider | undefined, E, R>;
  readonly material: Layer.Layer<BoatControlMaterial, never, BoatAllocationProvider | RM>;
  readonly idleTimeToLive: Duration.Input;
}): Effect.Effect<
  (
    accountId: BoatAccountId,
  ) => Effect.Effect<BoatControlMaterial["Service"] | undefined, E, Scope.Scope>,
  never,
  Scope.Scope | R | Exclude<RM, BoatAllocationProvider>
> =>
  Effect.gen(function* () {
    /** One account's control, released with the map's entry, idle or with the caller's scope. */
    const accountControl = (accountId: BoatAccountId) =>
      Layer.fresh(
        Layer.unwrap(
          Effect.map(options.providerOf(accountId), (provider) =>
            provider === undefined
              ? Layer.succeed(AccountControl, { control: undefined })
              : Layer.merge(
                  Layer.effect(
                    AccountControl,
                    Effect.map(BoatControlMaterial, (control) => ({ control })),
                  ).pipe(
                    Layer.provide(
                      options.material.pipe(
                        Layer.provide(
                          Layer.succeed(BoatAllocationProvider, {
                            deploymentId: provider.deploymentId,
                            ...(provider.accountId === null
                              ? {}
                              : { accountId: provider.accountId }),
                            api: provider.api,
                          }),
                        ),
                      ),
                    ),
                  ),
                  Layer.effectDiscard(
                    Effect.addFinalizer(() =>
                      Effect.logDebug(BOAT_ACCOUNT_CONTROL_RELEASED).pipe(
                        Effect.annotateLogs({
                          accountId: provider.accountId ?? "env",
                        }),
                      ),
                    ),
                  ),
                ),
          ),
        ),
      );
    const controls = yield* LayerMap.make(accountControl, {
      idleTimeToLive: options.idleTimeToLive,
    });
    /**
     * The account's control, held for the caller's scope. An account with no control (unknown,
     * or a store that failed) is dropped from the map at once, so the next call asks again.
     */
    return (accountId: BoatAccountId) =>
      controls.contextEffect(accountId).pipe(
        Effect.map((context) => Context.get(context, AccountControl).control),
        Effect.tap((control) =>
          control === undefined ? controls.invalidate(accountId) : Effect.void,
        ),
        Effect.onError(() => controls.invalidate(accountId)),
      );
  });

const make: Effect.Effect<
  BoatRunControl["Service"],
  BoatAccountStoreError,
  | SealantDB
  | CredentialCipher
  | BoatRunRepo
  | BoatInstallRepo
  | BoatAccountRepos
  | BoatRunControlSettings
  | Scope.Scope
> = Effect.gen(function* () {
  const options = yield* BoatRunControlSettings;
  const cipher = yield* CredentialCipher;
  // The repositories the directory reads, and the wallet routing of its Promise clients.
  const repos = yield* captureServices<BoatAccountRepos>();
  const runs = yield* BoatRunRepo;
  const fallback = options.defaultAccount;
  // A store that cannot say the install's name fails the process's build with its own error.
  const fallbackDeployment =
    fallback === undefined
      ? undefined
      : (yield* readBoatInstallNames({
          deploymentId: fallback.deploymentId,
          withBuilder: false,
        })).deploymentId;
  const defaultAccount =
    fallback === undefined || fallbackDeployment === undefined
      ? undefined
      : {
          api: installBoatApi({
            context: repos,
            credential: fallback.credential,
            deploymentId: fallbackDeployment,
            ...(options.clientFor === undefined ? {} : { clientFor: options.clientFor }),
          }),
          deploymentId: fallbackDeployment,
        };
  const directory = new BoatAccountDirectory({
    context: repos,
    cipher,
    ...(defaultAccount === undefined ? {} : { defaultAccount }),
    ...(options.clientFor === undefined ? {} : { clientFor: options.clientFor }),
  });

  const controlOf = yield* accountControls({
    providerOf: (accountId) => directory.provider(accountId),
    material: BoatControlMaterialLayer.layer,
    idleTimeToLive: options.idleTimeToLive ?? ACCOUNT_IDLE_TTL,
  });

  return boatAccountControl((runId) =>
    runs
      .get(runId)
      .pipe(
        Effect.flatMap((run) => (run === undefined ? Effect.undefined : controlOf(run.accountId))),
      ),
  );
});

export const layerNoDeps: Layer.Layer<
  BoatRunControl,
  BoatAccountStoreError,
  | SealantDB
  | CredentialCipher
  | BoatRunRepo
  | BoatInstallRepo
  | BoatAccountRepos
  | BoatRunControlSettings
> = Layer.effect(BoatRunControl, make);

export const layer: Layer.Layer<
  BoatRunControl,
  BoatAccountStoreError,
  SealantDB | CredentialCipher | BoatRunControlSettings
> = layerNoDeps.pipe(
  Layer.provide(
    Layer.mergeAll(
      BoatRunRepoLayer.layer,
      BoatInstallRepoLayer.layer,
      BoatAccountRepoLayer.layer,
      BoatAccountRemovalRepoLayer.layer,
      BoatWalletRepoLayer.layer,
      BoatObjectWalletRepoLayer.layer,
    ),
  ),
);
