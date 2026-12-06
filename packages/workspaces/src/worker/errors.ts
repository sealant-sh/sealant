import { Cause, Effect, Schema } from "effect";

/**
 * Single typed failure for the workspace build job pipeline.
 *
 * Repository services (`@sealant/db`) and the GitHub integration each fail with their own
 * tagged errors; this is the orchestration-owned boundary error those are normalised into so
 * the worker has one error channel to reason about. It carries the human-readable `message`
 * surfaced to operators, an optional machine `errorCode`, and the original `cause` (as a
 * `Schema.Defect`) for diagnostics.
 */
export class WorkspaceBuildJobProcessingError extends Schema.TaggedError<WorkspaceBuildJobProcessingError>()(
  "WorkspaceBuildJobProcessingError",
  {
    message: Schema.String,
    errorCode: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {}

const extractErrorCode = (cause: unknown): string | undefined => {
  if (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    typeof cause.code === "string"
  ) {
    return cause.code;
  }

  return undefined;
};

/**
 * Normalise an arbitrary failure (repo error, external rejection, thrown `Error`, …) into a
 * {@link WorkspaceBuildJobProcessingError}, preserving the original message and any `code`.
 */
export const toWorkspaceBuildJobProcessingError = (
  cause: unknown,
): WorkspaceBuildJobProcessingError => {
  if (cause instanceof WorkspaceBuildJobProcessingError) {
    return cause;
  }

  const errorCode = extractErrorCode(cause);

  return new WorkspaceBuildJobProcessingError({
    message: cause instanceof Error ? cause.message : "Workspace build job failed.",
    ...(errorCode === undefined ? {} : { errorCode }),
    cause,
  });
};

/**
 * Construct a {@link WorkspaceBuildJobProcessingError} for a domain failure the orchestration
 * raises itself (e.g. GitHub integration unavailable).
 */
export const workspaceBuildJobProcessingError = (input: {
  readonly message: string;
  readonly errorCode?: string;
  readonly cause?: unknown;
}): WorkspaceBuildJobProcessingError =>
  new WorkspaceBuildJobProcessingError({
    message: input.message,
    ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
    cause: input.cause ?? input.message,
  });

/**
 * Run a best-effort state update: a typed failure never propagates (so it cannot mask the
 * originating error) but is logged at warning, so a failed status update is still observable. A
 * defect (a bug, or an outage behind an `orDie`) is not an outcome to carry on from: it propagates,
 * logged at error, to the pass or attempt around it, as an interruption does. Shared by the
 * build-job and lifecycle pipelines; `pipelineName` prefixes the log line.
 */
export const swallowingFailure =
  (pipelineName: string, operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<void, never, R> =>
    effect.pipe(
      Effect.asVoid,
      Effect.tapDefect(() => Effect.logError(`${pipelineName} ${operation} failed with a defect.`)),
      Effect.catch((error) =>
        Effect.logWarning(`${pipelineName} ${operation} failed; continuing.`, Cause.fail(error)),
      ),
    );

/**
 * Answer `fallback` when a best-effort read or cleanup fails, for a call whose caller has a
 * conservative answer to carry on with (an executor's state taken as `unknown`, a label left off).
 * Only a typed failure falls back, quietly: it is one of the answers the caller planned for. A
 * defect (a bug, or an outage behind an `orDie`) is not an answer: it propagates, logged at error
 * with `operation`, and fails the pass or the attempt around it, as an interruption does.
 */
export const fallingBackTo =
  <B>(operation: string, fallback: B) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R> =>
    effect.pipe(
      Effect.tapDefect(() => Effect.logError(`${operation} failed with a defect.`)),
      Effect.catch(() => Effect.succeed(fallback)),
    );
