import { and, eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../client/service.js";
import { telemetryIngestLeases } from "../schema/telemetry.js";
import { TelemetryIngestLeaseError, TelemetryIngestLeases } from "./service.js";

export const make: Effect.Effect<TelemetryIngestLeases["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    const claim = Effect.fn("sealant.telemetry.claim_ingest_lease")(
      function* (input: Parameters<TelemetryIngestLeases["Service"]["claim"]>[0]) {
        const leaseExpiresAt = new Date(input.now.getTime() + input.ttlMillis);
        const claimed = yield* db
          .insert(telemetryIngestLeases)
          .values({
            runId: input.runId,
            leaseOwner: input.owner,
            leaseExpiresAt,
            updatedAt: input.now,
          })
          .onConflictDoUpdate({
            target: telemetryIngestLeases.runId,
            set: { leaseOwner: input.owner, leaseExpiresAt, updatedAt: input.now },
            // The row is taken only from a holder whose lease expired; a live one keeps it.
            setWhere: sql`${telemetryIngestLeases.leaseExpiresAt} <= ${input.now} or ${telemetryIngestLeases.leaseOwner} = ${input.owner}`,
          })
          .returning({ runId: telemetryIngestLeases.runId });
        return claimed.length > 0;
      },
      Effect.mapError((cause) => new TelemetryIngestLeaseError({ operation: "claim", cause })),
    );

    // A holder renews every few seconds for as long as it records a run: no span of its own.
    const renew = Effect.fnUntraced(
      function* (input: Parameters<TelemetryIngestLeases["Service"]["renew"]>[0]) {
        const renewed = yield* db
          .update(telemetryIngestLeases)
          .set({
            leaseExpiresAt: new Date(input.now.getTime() + input.ttlMillis),
            updatedAt: input.now,
          })
          .where(
            and(
              eq(telemetryIngestLeases.runId, input.runId),
              eq(telemetryIngestLeases.leaseOwner, input.owner),
            ),
          )
          .returning({ runId: telemetryIngestLeases.runId });
        return renewed.length > 0;
      },
      Effect.mapError((cause) => new TelemetryIngestLeaseError({ operation: "renew", cause })),
    );

    const release = Effect.fn("sealant.telemetry.release_ingest_lease")(
      function* (input: Parameters<TelemetryIngestLeases["Service"]["release"]>[0]) {
        yield* db
          .delete(telemetryIngestLeases)
          .where(
            and(
              eq(telemetryIngestLeases.runId, input.runId),
              eq(telemetryIngestLeases.leaseOwner, input.owner),
            ),
          );
      },
      Effect.mapError((cause) => new TelemetryIngestLeaseError({ operation: "release", cause })),
    );

    return TelemetryIngestLeases.of({ claim, renew, release });
  },
);

export const layer: Layer.Layer<TelemetryIngestLeases, never, SealantDB> = Layer.effect(
  TelemetryIngestLeases,
  make,
);

export { layerMemory, makeMemory } from "./memory.js";
