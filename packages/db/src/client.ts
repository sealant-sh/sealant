import * as PgClient from "@effect/sql-pg/PgClient";
import { parseDatabaseEnv } from "@sealant/validators/env";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Redacted from "effect/Redacted";

import { relations } from "./schema/relations.js";

// Build an Effect that, when run with required dependencies (PgClient + defaults),
// creates a Drizzle DB instance typed with schema and relations.
const dbEffect = PgDrizzle.makeWithDefaults({ relations });

// Extract the "success value" type from that Effect.
// This becomes the actual DB type (schema-aware).
export type DB = Effect.Success<typeof dbEffect>;

// Define a typed service tag for the Drizzle database client.
// Anywhere you `yield* SealantDB`, you'll get a value of type `DB`.
export class SealantDB extends Context.Service<SealantDB, DB>()("@sealant/db/SealantDB") {}

// Export a type alias for the service tag, so you can refer to it as `TSealantDB` in your code.
export type TSealantDB = Context.Service.Shape<typeof SealantDB>;

// Create a Layer that provides the SealantDB service by running `dbEffect`.
export const SealantDBLive = Layer.effect(SealantDB, dbEffect);

export const makeSealantDBLayer = (databaseUrl: string) => {
  return SealantDBLive.pipe(
    Layer.provide(
      PgClient.layer({
        url: Redacted.make(databaseUrl),
      }),
    ),
  );
};

/** A database handle that owns its connection pool until it is closed. */
export interface SealantDBHandle extends AsyncDisposable {
  readonly db: DB;
  /** Closes the connection pool; later queries on `db` fail. Safe to call more than once. */
  readonly close: () => Promise<void>;
}

/**
 * Opens a database handle for code that is not Effect (a script, a framework's server context, a
 * test), its pool held by a runtime the handle owns until `close` (or `await using`). Effect code
 * provides {@link makeSealantDBLayer} instead.
 */
export const openSealantDB = async (databaseUrl: string): Promise<SealantDBHandle> => {
  const runtime = ManagedRuntime.make(makeSealantDBLayer(databaseUrl));
  const close = () => runtime.dispose();
  const db = await runtime.runPromise(Effect.service(SealantDB)).catch(async (error: unknown) => {
    await close();
    throw error;
  });
  return { db, close, [Symbol.asyncDispose]: close };
};

/**
 * Opens the handle for the database the environment names (`DATABASE_URL`), for a host that is not
 * Effect: the caller owns it and closes it.
 */
export const openSealantDBFromEnv = async (
  input: Record<string, string | undefined> = process.env,
): Promise<SealantDBHandle> => openSealantDB(parseDatabaseEnv(input).DATABASE_URL);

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
