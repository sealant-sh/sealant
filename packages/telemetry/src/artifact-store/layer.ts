import { SealantDB, telemetryArtifacts, type TSealantDB } from "@sealant/db";
import { and, eq } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { ArtifactStoreInvariantError, withArtifactStoreError } from "../errors.js";
import { ArtifactStore, type ArtifactStoreService } from "./service.js";

export const makeInlineByteaArtifactStore = (db: TSealantDB): ArtifactStoreService => ({
  put: (input) =>
    withArtifactStoreError(
      "put",
      db
        .insert(telemetryArtifacts)
        .values({
          id: `tart_${input.runId}_${input.algo}_${input.hash.slice(0, 24)}`,
          runId: input.runId,
          algo: input.algo,
          hash: input.hash,
          byteSize: input.byteSize,
          storageBackend: "inline",
          inlineBytes: Buffer.from(input.bytes),
        })
        .onConflictDoNothing(),
    ).pipe(Effect.asVoid),

  get: (input) =>
    withArtifactStoreError(
      "get",
      Effect.gen(function* () {
        const [row] = yield* db
          .select()
          .from(telemetryArtifacts)
          .where(
            and(
              eq(telemetryArtifacts.runId, input.runId),
              eq(telemetryArtifacts.algo, input.algo),
              eq(telemetryArtifacts.hash, input.hash),
            ),
          )
          .limit(1);

        if (row === undefined || row.inlineBytes === null) {
          return yield* new ArtifactStoreInvariantError({
            operation: "get",
            message: `Artifact ${input.algo}:${input.hash} not found for run ${input.runId}.`,
          });
        }

        return new Uint8Array(row.inlineBytes);
      }),
    ),
});

export const make: Effect.Effect<ArtifactStore["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    return makeInlineByteaArtifactStore(db);
  },
);

export const layer: Layer.Layer<ArtifactStore, never, SealantDB> = Layer.effect(
  ArtifactStore,
  make,
);
