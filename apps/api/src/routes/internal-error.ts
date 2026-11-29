/**
 * How a route answers a failure it has no better answer for: a 500 whose message is a fixed
 * sentence the route wrote. The failure's own message never reaches the response. A repository
 * error carries the driver's message, which for a failed query is
 * `Failed query: <sql>\nparams: <values>`, so copying it would hand the caller the SQL and every
 * value bound to it. The failure itself is logged here, with its full cause, for whoever runs the
 * server.
 */
import { Cause, Effect } from "effect";

export interface InternalErrors<F> {
  /** Logs `error` with its cause and fails with the route's 500 carrying only `message`. */
  readonly failInternal: (message: string, error: unknown) => Effect.Effect<never, F>;
  /** Answers every failure of `self` as the route's 500 carrying only `message`. */
  readonly withInternalError: <A, E, R>(
    self: Effect.Effect<A, E, R>,
    message: string,
  ) => Effect.Effect<A, F, R>;
}

/** The two 500 helpers over a route module's own internal-server-error class. */
export const internalErrors = <F>(make: (message: string) => F): InternalErrors<F> => {
  const failInternal = (message: string, error: unknown): Effect.Effect<never, F> =>
    Effect.logError(message, Cause.fail(error)).pipe(Effect.andThen(Effect.fail(make(message))));
  return {
    failInternal,
    withInternalError: (self, message) =>
      self.pipe(Effect.catch((error) => failInternal(message, error))),
  };
};
