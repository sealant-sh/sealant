import { runs, SealantDB, type TSealantDB } from "@sealant/db";
import { eq, inArray } from "drizzle-orm";
import { Effect, Layer } from "effect";

import {
  ExecutionRunLookupError,
  ExecutionRunResolver,
  type ExecutionRunResolverService,
} from "./service.js";

export const makeExecutionRunResolver = (db: TSealantDB): ExecutionRunResolverService => ({
  resolve: (input) =>
    Effect.gen(function* () {
      const ids = [...input.executionIds];
      if (ids.length === 0) {
        return new Map<string, string>();
      }
      const [defaultRun] = yield* db
        .select({ workspaceId: runs.workspaceId })
        .from(runs)
        .where(eq(runs.id, input.defaultRunId))
        .limit(1);
      if (defaultRun === undefined) {
        return new Map<string, string>();
      }
      const candidates = yield* db
        .select({ id: runs.id, workspaceId: runs.workspaceId })
        .from(runs)
        .where(inArray(runs.id, ids));
      return new Map(
        candidates
          .filter((candidate) => candidate.workspaceId === defaultRun.workspaceId)
          .map((candidate) => [candidate.id, candidate.id]),
      );
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ExecutionRunLookupError({
            message: "Could not read the runs execution ids name.",
            cause,
          }),
      ),
    ),
});

export const make: Effect.Effect<ExecutionRunResolver["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    return makeExecutionRunResolver(db);
  },
);

export const layer: Layer.Layer<ExecutionRunResolver, never, SealantDB> = Layer.effect(
  ExecutionRunResolver,
  make,
);
