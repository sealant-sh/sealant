import { Effect, Layer } from "effect";
import { SqlError } from "effect/sql/SqlError";
import { SealantDB } from "../../client/service.js";
import { DatabaseTransaction, DatabaseTransactionError, type DatabaseTransactionService } from "./service.js";

export const make: Effect.Effect<DatabaseTransaction["Service"], never, SealantDB> = Effect.gen(function* () {
      const db = yield* SealantDB;
      return {
        run: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          db
            .transaction(() => effect)
            .pipe(
              // Only the transaction's own failure (begin, commit) is translated; the effect's
              // errors pass through as they are.
              Effect.mapError((error) =>
                error instanceof SqlError
                  ? new DatabaseTransactionError({ message: error.message, cause: error })
                  : error,
              ),
            ),
      } satisfies DatabaseTransactionService;
    });

export const layer: Layer.Layer<DatabaseTransaction, never, SealantDB> = Layer.effect(DatabaseTransaction, make);
