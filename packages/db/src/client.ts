import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type { SqlError } from "effect/sql/SqlError";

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

export const makeSealantDBLayer = (databaseUrl: string): Layer.Layer<SealantDB, SqlError> => {
  return SealantDBLive.pipe(
    Layer.provide(
      PgClient.layer({
        url: Redacted.make(databaseUrl),
      }),
    ),
  );
};
