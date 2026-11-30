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
 * A database handle for a host that keeps one for its whole life: its pool is never closed, so it
 * lasts as long as the process. Anything that ends sooner opens one with {@link openSealantDB}
 * and closes it.
 */
export const createSealantDB = async (databaseUrl: string): Promise<DB> =>
  (await openSealantDB(databaseUrl)).db;

export const createSealantDBFromEnv = async (
  input: Record<string, string | undefined> = process.env,
): Promise<DB> => {
  const env = parseDatabaseEnv(input);
  return createSealantDB(env.DATABASE_URL);
};
