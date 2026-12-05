import { Effect, Schema } from "effect";

/**
 * A Promise call the worker makes to a runtime, Docker, a stager or another host API failed.
 * `message` is the failure's own message, so logs and recorded reasons read as before; `cause` is
 * what the call threw, with any marker it carries (`isRemovalPending` and `isRemovalRefusal` read
 * through it).
 */
export class RuntimeCallError extends Schema.TaggedError<RuntimeCallError>()("RuntimeCallError", {
  /** What was asked, in words, e.g. `the runtime's removal of the executor`. */
  call: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export const runtimeCallError = (call: string, cause: unknown): RuntimeCallError =>
  new RuntimeCallError({
    call,
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

/**
 * `run` as an effect that fails with {@link RuntimeCallError}. It is handed the fiber's abort
 * signal: interrupting the fiber (a timeout, a shutdown) aborts a call that takes one.
 */
export const runtimeCall = <A>(
  call: string,
  run: (signal: AbortSignal) => PromiseLike<A>,
): Effect.Effect<A, RuntimeCallError> =>
  Effect.tryPromise({ try: run, catch: (cause) => runtimeCallError(call, cause) });
