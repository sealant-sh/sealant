import { Redacted } from "effect";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Scope from "effect/Scope";
import type { SqlError } from "effect/sql/SqlError";

import * as SealantDBLayer from "../client/layer.js";
import { type DB, SealantDB } from "../client/service.js";

/**
 * Database handles for tests and the scripts beside them. An Effect test is provided
 * `SealantDBLayer.layerFromUrl` and yields `SealantDB`, or takes `scopedSealantDB` for a second
 * handle. A non-Effect host (a script, the web app) opens one with `openSealantDB`: its pool is held
 * by a runtime the handle owns until it is closed.
 */

/**
 * A database handle for an Effect test that needs a second one beside the `SealantDB` it is
 * provided (another database, or a second pool on the same one): its pool closes with the scope.
 */
export const scopedSealantDB = (databaseUrl: string): Effect.Effect<DB, SqlError, Scope.Scope> =>
  Effect.gen(function* () {
    // A memo map of its own: the caller's (a test's layer block) may already hold
    // `SealantDBLayer.layer` built over another URL, and would hand that pool back.
    const memoMap = yield* Layer.makeMemoMap;
    const context = yield* Layer.buildWithMemoMap(
      SealantDBLayer.layerFromUrl(Redacted.make(databaseUrl)),
      memoMap,
      yield* Scope.Scope,
    );
    return Context.get(context, SealantDB);
  });

/** A database handle that owns its connection pool until it is closed. */
export interface SealantDBHandle extends AsyncDisposable {
  readonly db: DB;
  /** Closes the connection pool; later queries on `db` fail. Safe to call more than once. */
  readonly close: () => Promise<void>;
}

/** Opens a database handle, its pool held until `close` (or `await using`). */
export const openSealantDB = async (databaseUrl: string): Promise<SealantDBHandle> => {
  const runtime = ManagedRuntime.make(SealantDBLayer.layerFromUrl(Redacted.make(databaseUrl)));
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
