import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";

import * as SealantDBLayer from "../client/layer.js";
import { type DB, SealantDB } from "../client/service.js";

/**
 * Database handles for tests and the scripts beside them, which are not Effect: each handle's pool
 * is held by a runtime the handle owns until it is closed. Effect code provides
 * `SealantDBLayer.layerFromUrl`; a non-Effect host (the web app) keeps its own runtime.
 */

/** A database handle that owns its connection pool until it is closed. */
export interface SealantDBHandle extends AsyncDisposable {
  readonly db: DB;
  /** Closes the connection pool; later queries on `db` fail. Safe to call more than once. */
  readonly close: () => Promise<void>;
}

/** Opens a database handle, its pool held until `close` (or `await using`). */
export const openSealantDB = async (databaseUrl: string): Promise<SealantDBHandle> => {
  const runtime = ManagedRuntime.make(SealantDBLayer.layerFromUrl(databaseUrl));
  const close = () => runtime.dispose();
  const db = await runtime.runPromise(Effect.service(SealantDB)).catch(async (error: unknown) => {
    await close();
    throw error;
  });
  return { db, close, [Symbol.asyncDispose]: close };
};

/** Database handles opened by one owner (a test file) and closed together. */
export interface SealantDBs {
  /** Opens a handle, kept to be closed with the others. */
  readonly open: (databaseUrl: string) => Promise<DB>;
  /** Closes every handle opened so far. */
  readonly close: () => Promise<void>;
}

/** Starts an empty set of handles; nothing is opened until `open`. */
export const makeSealantDBs = (): SealantDBs => {
  const handles: SealantDBHandle[] = [];
  return {
    open: async (databaseUrl) => {
      const handle = await openSealantDB(databaseUrl);
      handles.push(handle);
      return handle.db;
    },
    close: async () => {
      await Promise.all(handles.splice(0).map((handle) => handle.close()));
    },
  };
};
