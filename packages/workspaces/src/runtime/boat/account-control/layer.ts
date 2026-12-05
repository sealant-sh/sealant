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
import { Context, Effect, FiberSet, Layer, RcMap, type Scope } from "effect";

import { runtimeCall } from "../../runtime-call.js";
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
  // The directory and the install's client are Promise code: their reads run on this layer's
  // services and observers, as fibers its scope interrupts when it closes.
  const runOnRepos = yield* FiberSet.makeRuntimePromise<BoatAccountRepos>();
  const runs = yield* BoatRunRepo;
  // Each account's subgraph is built from the services this layer was given, never from a
  // second copy of them.
  const context = yield* Effect.context<SealantDB | CredentialCipher>();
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
            run: runOnRepos,
            credential: fallback.credential,
            deploymentId: fallbackDeployment,
            ...(options.clientFor === undefined ? {} : { clientFor: options.clientFor }),
          }),
          deploymentId: fallbackDeployment,
        };
  const directory = new BoatAccountDirectory({
    run: runOnRepos,
    cipher,
    ...(defaultAccount === undefined ? {} : { defaultAccount }),
    ...(options.clientFor === undefined ? {} : { clientFor: options.clientFor }),
  });

  /** One account's control, built in the scope the map gives its entry. */
  const buildControl = Effect.fnUntraced(function* (accountId: BoatAccountId) {
    const provider = yield* runtimeCall("reading the Boat account", () =>
      directory.provider(accountId),
    );
    if (provider === undefined) return undefined;
    const built = yield* Layer.build(
      BoatControlMaterialLayer.layer.pipe(
        Layer.provide(
          Layer.succeed(BoatAllocationProvider, {
            deploymentId: provider.deploymentId,
            ...(provider.accountId === null ? {} : { accountId: provider.accountId }),
            api: provider.api,
          }),
        ),
      ),
    ).pipe(Effect.provideContext(context));
    return Context.get(built, BoatControlMaterial);
  });
  const controls = yield* RcMap.make({
    lookup: buildControl,
    idleTimeToLive: ACCOUNT_IDLE_TTL,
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
