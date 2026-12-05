import {
  BoatAccountRemovalRepoLayer,
  BoatAccountRepoLayer,
  BoatInstallRepoLayer,
  BoatObjectWalletRepoLayer,
  BoatWalletRepoLayer,
  type DB,
  SealantDB,
} from "@sealant/db";
import { Effect, Layer } from "effect";

import type { EffectRunner } from "../../effect-runner.js";
import type { BoatAccountRepos } from "./accounts.js";
import type { BoatKeyRepos } from "./key-refresh.js";

/** A test's runner over the Boat account repositories on `db`, as the worker's graph has them. */
const reposRunner =
  <R>(repos: Layer.Layer<R>): EffectRunner<R> =>
  (effect, options) =>
    Effect.runPromise(Effect.provide(effect, repos), options);

/** What a key's check and its report run on (`refreshBoatKeyReports`, `openStoredBoatKey`). */
export const boatKeyReposRunner = (db: DB): EffectRunner<BoatKeyRepos> =>
  reposRunner(
    Layer.mergeAll(
      BoatAccountRepoLayer.layer,
      BoatWalletRepoLayer.layer,
      BoatInstallRepoLayer.layer,
    ).pipe(Layer.provide(Layer.succeed(SealantDB, db))),
  );

/** What an install's account directory and its own client run on (`BoatAccountDirectory`). */
export const boatAccountReposRunner = (db: DB): EffectRunner<BoatAccountRepos> =>
  reposRunner(
    Layer.mergeAll(
      BoatAccountRepoLayer.layer,
      BoatAccountRemovalRepoLayer.layer,
      BoatWalletRepoLayer.layer,
      BoatObjectWalletRepoLayer.layer,
    ).pipe(Layer.provide(Layer.succeed(SealantDB, db))),
  );
