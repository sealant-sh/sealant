import { CredentialCipher } from "@sealant/credentials";
import { BoatAccountRepoLive, BoatRunRepo, BoatRunRepoLive, SealantDB } from "@sealant/db";
import { Cache, Context, Duration, Effect, Exit, Layer, Scope } from "effect";

import { boatAccountControl } from "./account-router.js";
import {
  BoatAccountDirectory,
  installBoatApi,
  type BoatAccountId,
  type BoatClientFactory,
} from "./accounts.js";
import type { BoatSecret } from "./config.js";
import { BoatControlMaterial, boatControlMaterialLayer } from "./control-material.js";
import { readBoatInstallNames } from "./provider-env.js";
import { BoatAllocationProvider } from "./provider.js";

/** One entry per Boat account of the install: never evicted, so never built twice. */
const ACCOUNT_CAPACITY = Number.MAX_SAFE_INTEGER;

/**
 * The API's Boat control over every account of the install, for a process root that holds its
 * database and cipher as services. A connection to a run is opened with the key of the account
 * the run was created under. Each account's control is built once, on the first connection to
 * one of its runs, in a scope of its own under this layer's, and released with it. An account
 * nothing is known of yet (an unknown id, a store that failed) is asked again next time.
 *
 * `defaultAccount` is the env key, where the install has one (its client names the install's
 * wallet, `installBoatApi`), and the deployment its env names; without one, the install's stored
 * name, the worker's too. An install with no env key still opens its stored accounts' runs.
 */
export const boatAccountControlMaterialLayer = (options: {
  readonly defaultAccount?: {
    readonly deploymentId: string | undefined;
    readonly credential: BoatSecret;
  };
  readonly clientFor?: BoatClientFactory;
}): Layer.Layer<BoatControlMaterial, never, SealantDB | CredentialCipher> =>
  Layer.effect(
    BoatControlMaterial,
    Effect.gen(function* () {
      const db = yield* SealantDB;
      const cipher = yield* CredentialCipher;
      const runs = yield* BoatRunRepo;
      const scope = yield* Scope.Scope;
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
                db,
                credential: fallback.credential,
                deploymentId: fallbackDeployment,
                ...(options.clientFor === undefined ? {} : { clientFor: options.clientFor }),
              }),
              deploymentId: fallbackDeployment,
            };
      const directory = new BoatAccountDirectory({
        db,
        cipher,
        ...(defaultAccount === undefined ? {} : { defaultAccount }),
        ...(options.clientFor === undefined ? {} : { clientFor: options.clientFor }),
      });

      /** One account's control, built in a scope forked from this layer's. */
      const buildControl = Effect.fnUntraced(function* (accountId: BoatAccountId) {
        const provider = yield* Effect.tryPromise(() => directory.provider(accountId));
        if (provider === undefined) return undefined;
        const owned = yield* Scope.fork(scope, "sequential");
        const built = yield* Layer.buildWithScope(
          boatControlMaterialLayer.pipe(
            Layer.provide(
              Layer.succeed(BoatAllocationProvider, {
                deploymentId: provider.deploymentId,
                ...(provider.accountId === null ? {} : { accountId: provider.accountId }),
                api: provider.api,
              }),
            ),
          ),
          owned,
        ).pipe(
          Effect.provideContext(context),
          Effect.onError((cause) => Scope.close(owned, Exit.failCause(cause))),
        );
        return Context.get(built, BoatControlMaterial);
      });
      const controls = yield* Cache.makeWith(buildControl, {
        capacity: ACCOUNT_CAPACITY,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) && exit.value !== undefined ? Duration.infinity : Duration.zero,
      });

      return boatAccountControl((runId) =>
        runs
          .get(runId)
          .pipe(
            Effect.flatMap((run) =>
              run === undefined ? Effect.undefined : Cache.get(controls, run.accountId),
            ),
          ),
      );
    }),
  ).pipe(Layer.provide(Layer.mergeAll(BoatRunRepoLive, BoatAccountRepoLive)));
