import { Context, Effect, Schema } from "effect";

export class DatabaseTransactionError extends Schema.TaggedError<DatabaseTransactionError>()(
  "DatabaseTransactionError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/**
 * Run several repository operations as ONE database transaction. The repositories share the
 * process's Postgres client, and a transaction is ambient to the fiber that runs it: every query
 * any repository makes inside `run` joins it, and a failure of the effect rolls all of them back.
 */
export interface DatabaseTransactionService {
  readonly run: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | DatabaseTransactionError, R>;
}

export class DatabaseTransaction extends Context.Service<
  DatabaseTransaction,
  DatabaseTransactionService
>()("@sealant/db/repositories/transaction/DatabaseTransaction") {}
