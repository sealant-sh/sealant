import { Effect, Schema } from "effect";

/**
 * A call the worker makes to a runtime, Docker, a stager or another host API failed. `message` is
 * the failure's own message, so logs and recorded reasons read as before; `cause` is what failed,
 * with any marker it carries (`isRemovalPending` and `isRemovalRefusal` read through it).
 */
export class RuntimeCallError extends Schema.TaggedError<RuntimeCallError>()("RuntimeCallError", {
  /** What was asked, in words, e.g. `the runtime's removal of the executor`. */
  call: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

export const runtimeCallError = (call: string, cause: unknown): RuntimeCallError =>
  new RuntimeCallError({ call, message: messageOf(cause), cause });

/**
 * `run` as an effect that fails with {@link RuntimeCallError}. It is handed the fiber's abort
 * signal: interrupting the fiber (a timeout, a shutdown) aborts a call that takes one.
 */
export const runtimeCall = <A>(
  call: string,
  run: (signal: AbortSignal) => PromiseLike<A>,
): Effect.Effect<A, RuntimeCallError> =>
  Effect.tryPromise({ try: run, catch: (cause) => runtimeCallError(call, cause) });

/**
 * A runtime adapter's lifecycle call failed (`RuntimeAdapter.launch`, `stop`, `inspect`, …).
 * `cause` is what failed inside the adapter: the error a `docker` child, a platform client or a
 * store raised, with any marker it carries (`removalRefused`, `removalPending`) or the
 * `LaunchRetainedError` a capture launch that kept its executor fails with. `message` is its own.
 */
export class RuntimeAdapterError extends Schema.TaggedError<RuntimeAdapterError>()(
  "RuntimeAdapterError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/** `cause` as an adapter's failure; one that already is passes through unchanged. */
export const runtimeAdapterError = (cause: unknown): RuntimeAdapterError =>
  cause instanceof RuntimeAdapterError
    ? cause
    : new RuntimeAdapterError({ message: messageOf(cause), cause });

/**
 * A Promise call an adapter makes to its runtime (a `docker` child, a platform client), as an
 * effect that fails with {@link RuntimeAdapterError}. It is handed the fiber's abort signal, so
 * interrupting the adapter's call stops the runtime work it started.
 */
export const adapterTry = <A>(
  run: (signal: AbortSignal) => PromiseLike<A>,
): Effect.Effect<A, RuntimeAdapterError> =>
  Effect.tryPromise({ try: run, catch: runtimeAdapterError });

/** A synchronous step of an adapter that throws (a decode, a check), as a typed failure. */
export const adapterSync = <A>(run: () => A): Effect.Effect<A, RuntimeAdapterError> =>
  Effect.try({ try: run, catch: runtimeAdapterError });

/** An adapter's refusal or failure, in its own words, as a typed failure. */
export const adapterFail = (error: Error | string): Effect.Effect<never, RuntimeAdapterError> =>
  Effect.fail(runtimeAdapterError(typeof error === "string" ? new Error(error) : error));

/**
 * An adapter's lifecycle call as the caller describes it: its failure becomes a
 * {@link RuntimeCallError} whose `cause` is the adapter's own cause, so the markers and
 * `LaunchRetainedError` read as they did when the adapters returned Promises.
 */
export const adapterCall = <A>(
  call: string,
  effect: Effect.Effect<A, RuntimeAdapterError>,
): Effect.Effect<A, RuntimeCallError> =>
  Effect.mapError(effect, (error) => runtimeCallError(call, error.cause));
