import {
  BoatAccountRemovalRepoLayer,
  BoatAccountRepoLayer,
  BoatInstallRepoLayer,
  BoatObjectWalletRepoLayer,
  BoatWalletRepoLayer,
  type DB,
  SealantDB,
} from "@sealant/db";
import { type Context, Effect, Layer } from "effect";

import type { BoatAccountRepos } from "./accounts.js";
import type { BoatKeyRepos } from "./key-refresh.js";

/** What a key's check and its report run on (`refreshBoatKeyReports`, `openStoredBoatKey`). */
export const boatKeyRepos = (db: DB): Layer.Layer<BoatKeyRepos> =>
  Layer.mergeAll(
    BoatAccountRepoLayer.layer,
    BoatWalletRepoLayer.layer,
    BoatInstallRepoLayer.layer,
  ).pipe(Layer.provide(Layer.succeed(SealantDB, db)));

/** What an install's account directory and its own client read (`BoatAccountDirectory`). */
export const boatAccountRepos = (db: DB): Layer.Layer<BoatAccountRepos> =>
  Layer.mergeAll(
    BoatAccountRepoLayer.layer,
    BoatAccountRemovalRepoLayer.layer,
    BoatWalletRepoLayer.layer,
    BoatObjectWalletRepoLayer.layer,
  ).pipe(Layer.provide(Layer.succeed(SealantDB, db)));

/**
 * The account repositories on `db` as the context an account directory or the install's client
 * is built with, as the worker's graph captures it.
 */
export const boatAccountReposContext = (db: DB): Promise<Context.Context<BoatAccountRepos>> =>
  Effect.runPromise(Effect.scoped(Layer.build(boatAccountRepos(db))));
