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
import { Context, Effect, Layer, LayerMap, type Scope } from "effect";

import { boatAccountControl } from "../account-router.js";
import {
  BoatAccountDirectory,
  installBoatApi,
  type BoatAccountId,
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

  /**
   * One account's control: its guest control and repositories over the account's own provider (a
   * value the directory computed), released with the map's entry, idle or with this layer.
   */
  const accountControl = (accountId: BoatAccountId) =>
    Layer.unwrap(
      Effect.map(directory.provider(accountId), (provider) =>
        provider === undefined
          ? Layer.succeed(AccountControl, { control: undefined })
          : Layer.merge(
              Layer.effect(
                AccountControl,
                Effect.map(BoatControlMaterial, (control) => ({ control })),
              ).pipe(
                Layer.provide(
                  BoatControlMaterialLayer.layer.pipe(
                    Layer.provide(
                      Layer.succeed(BoatAllocationProvider, {
                        deploymentId: provider.deploymentId,
                        ...(provider.accountId === null ? {} : { accountId: provider.accountId }),
                        api: provider.api,
                      }),
                    ),
                  ),
                ),
              ),
              Layer.effectDiscard(
                Effect.addFinalizer(() =>
                  Effect.logDebug(BOAT_ACCOUNT_CONTROL_RELEASED).pipe(
                    Effect.annotateLogs({ accountId: provider.accountId ?? "env" }),
                  ),
                ),
              ),
            ),
      ),
    );
  const controls = yield* LayerMap.make(accountControl, {
    idleTimeToLive: options.idleTimeToLive ?? ACCOUNT_IDLE_TTL,
  });

  /**
   * The account's control, held for the caller's scope. An account with no control (unknown,
   * or a store that failed) is dropped from the map at once, so the next call asks again.
   */
  const controlOf = (accountId: BoatAccountId) =>
    controls.contextEffect(accountId).pipe(
      Effect.map((context) => Context.get(context, AccountControl).control),
      Effect.tap((control) =>
        control === undefined ? controls.invalidate(accountId) : Effect.void,
      ),
      Effect.onError(() => controls.invalidate(accountId)),
    );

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
