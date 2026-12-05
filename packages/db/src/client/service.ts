import type * as PgClient from "@effect/sql-pg/PgClient";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import * as Context from "effect/Context";

import type { relations } from "../schema/relations.js";

/** The Drizzle database client, typed with sealant's schema and relations. */
export type DB = EffectPgDatabase<typeof relations> & { $client: PgClient.PgClient };

// Anywhere you `yield* SealantDB`, you get a value of type `DB`.
export class SealantDB extends Context.Service<SealantDB, DB>()("@sealant/db/client/SealantDB") {}

// The service shape under its own name, so code can refer to it as `TSealantDB`.
export type TSealantDB = Context.Service.Shape<typeof SealantDB>;
