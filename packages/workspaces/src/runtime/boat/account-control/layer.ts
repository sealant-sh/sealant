import { CredentialCipher } from "@sealant/credentials";
import {
  BoatAccountRemovalRepoLayer,
  BoatAccountRepoLayer,
  type BoatInstallRepo,
  BoatInstallRepoLayer,
  BoatObjectWalletRepoLayer,
  BoatRunRepo,
  BoatRunRepoLayer,
  BoatWalletRepoLayer,
  type SealantDB,
} from "@sealant/db";
import { Context, Effect, Layer, RcMap, type Scope } from "effect";

import { captureServices } from "../../../captured-services.js";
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

const make: Effect.Effect<
  BoatRunControl["Service"],
  never,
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
  // A store that cannot say the install's name fails the process's build, as it always has.
  const fallbackDeployment =
    fallback === undefined
      ? undefined
      : (yield* readBoatInstallNames({
          deploymentId: fallback.deploymentId,
          withBuilder: false,
        }).pipe(Effect.orDie)).deploymentId;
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
   * One account's control, built in the scope the map gives its entry. The map runs the lookup on
   * this layer's services with the entry's own scope, so the subgraph is released when the entry
   * is (SLNT-1547: re-providing a context captured here swapped that scope for the process's, and
   * an idle account's control was never released).
   */
  const buildControl = Effect.fnUntraced(function* (accountId: BoatAccountId) {
    const provider = yield* directory.provider(accountId);
    if (provider === undefined) return undefined;
    const built = yield* Layer.build(
      Layer.merge(
        BoatControlMaterialLayer.layer.pipe(
          Layer.provide(
            Layer.succeed(BoatAllocationProvider, {
              deploymentId: provider.deploymentId,
              ...(provider.accountId === null ? {} : { accountId: provider.accountId }),
              api: provider.api,
            }),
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
    );
    return Context.get(built, BoatControlMaterial);
  });
  const controls = yield* RcMap.make({
    lookup: buildControl,
    idleTimeToLive: options.idleTimeToLive ?? ACCOUNT_IDLE_TTL,
  });

  /**
   * The account's control, held for the caller's scope. An account with no control (unknown,
   * or a store that failed) is dropped from the map at once, so the next call asks again.
   */
  const controlOf = (accountId: BoatAccountId) =>
    RcMap.get(controls, accountId).pipe(
      Effect.tap((control) =>
        control === undefined ? RcMap.invalidate(controls, accountId) : Effect.void,
      ),
      Effect.onError(() => RcMap.invalidate(controls, accountId)),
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
  never,
  | SealantDB
  | CredentialCipher
  | BoatRunRepo
  | BoatInstallRepo
  | BoatAccountRepos
  | BoatRunControlSettings
> = Layer.effect(BoatRunControl, make);

export const layer: Layer.Layer<
  BoatRunControl,
  never,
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
