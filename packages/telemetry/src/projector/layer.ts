import {
  SealantDB,
  telemetryEvents,
  telemetryScrollback,
  telemetryTimeline,
  type NewTelemetryScrollbackRow,
  type TSealantDB,
} from "@sealant/db";
import { asc, eq } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { withTelemetryProjectorError } from "../errors.js";
import { deriveScrollbackRow, deriveTimelineRow, eventRowToNormalized } from "../normalize.js";
import { TelemetryProjector, type TelemetryProjectorService } from "./service.js";

export const makeTelemetryProjector = (db: TSealantDB): TelemetryProjectorService => ({
  rebuild: (runId) =>
    withTelemetryProjectorError(
      "rebuild",
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.delete(telemetryTimeline).where(eq(telemetryTimeline.runId, runId));
          yield* tx.delete(telemetryScrollback).where(eq(telemetryScrollback.runId, runId));

          const rows = yield* tx
            .select()
            .from(telemetryEvents)
            .where(eq(telemetryEvents.runId, runId))
            .orderBy(asc(telemetryEvents.runtimeId), asc(telemetryEvents.sequence));
          if (rows.length === 0) {
            return;
          }

          const normalized = rows.map(eventRowToNormalized);
          yield* tx
            .insert(telemetryTimeline)
            .values(normalized.map((event) => deriveTimelineRow(event, runId)))
            .onConflictDoNothing();

          const scrollbackRows = normalized
            .map((event) => deriveScrollbackRow(event, runId))
            .filter((row): row is NewTelemetryScrollbackRow => row !== undefined);
          if (scrollbackRows.length > 0) {
            yield* tx.insert(telemetryScrollback).values(scrollbackRows).onConflictDoNothing();
          }
        }),
      ),
    ),
});

export const make: Effect.Effect<TelemetryProjector["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    return makeTelemetryProjector(db);
  },
);

export const layer: Layer.Layer<TelemetryProjector, never, SealantDB> = Layer.effect(
  TelemetryProjector,
  make,
);
