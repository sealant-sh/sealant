import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type { SqlError } from "effect/sql/SqlError";

import { relations } from "../schema/relations.js";
import { SealantDB } from "./service.js";

// Builds the Drizzle client over the Postgres client the composition root provides.
export const make: Effect.Effect<SealantDB["Service"], never, PgClient.PgClient> =
  PgDrizzle.makeWithDefaults({ relations });

export const layer: Layer.Layer<SealantDB, never, PgClient.PgClient> = Layer.effect(
  SealantDB,
  make,
);

/** `layer` over its own Postgres client, for a process that holds one database URL. */
export const layerFromUrl: (
  databaseUrl: Redacted.Redacted<string>,
) => Layer.Layer<SealantDB, SqlError> = (databaseUrl) =>
  layer.pipe(Layer.provide(PgClient.layer({ url: databaseUrl })));
