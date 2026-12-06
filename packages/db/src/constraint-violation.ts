import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Option } from "effect";
import { ConstraintError, isSqlError, UniqueViolation } from "effect/sql/SqlError";

/** A constraint Postgres refused a write with. */
export type ConstraintViolation = "unique" | "foreign-key";

/** The SQLSTATE a refused write carries on the driver's error. */
const sqlStateOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

/**
 * Which constraint refused a write, read from the query's own typed failure: a Drizzle query error
 * holds the client's `SqlError` as the failure of an Effect `Cause`, classified by SQLSTATE
 * (`UniqueViolation` for 23505, `ConstraintError` with the driver's 23503 for a foreign key). A
 * defect is never read: only a failure the query reported.
 */
export const constraintViolationOf = (error: unknown): ConstraintViolation | undefined => {
  const failure =
    error instanceof EffectDrizzleQueryError
      ? Cause.isCause(error.cause)
        ? Option.getOrUndefined(Cause.findErrorOption(error.cause))
        : error.cause
      : error;
  if (!isSqlError(failure)) return undefined;
  const reason = failure.reason;
  if (reason instanceof UniqueViolation) return "unique";
  if (reason instanceof ConstraintError && sqlStateOf(reason.cause) === "23503")
    return "foreign-key";
  return undefined;
};
