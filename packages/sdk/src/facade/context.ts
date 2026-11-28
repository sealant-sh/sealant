import type { Effect } from "effect";

import type { SdkRuntime, SdkServices } from "../effect/runtime.js";
import { captureCallerTrace, type CallerTrace } from "../effect/trace.js";
import type { SealantInternalConfig } from "../internal/config.js";

/** What every facade object needs: the execution boundary and the resolved (host-local) config. */
export interface SdkContext {
  readonly runtime: SdkRuntime;
  readonly config: SealantInternalConfig;
}

/** The caller's trace right now (see `captureCallerTrace`); call it before a call's first `await`. */
export const captureTrace = (ctx: SdkContext): CallerTrace | undefined =>
  captureCallerTrace(ctx.config.traceContext);

/**
 * A `run` bound to the caller's trace captured now, for a call that makes several requests across
 * `await`s (a polling loop), so each continues the trace the call started in.
 */
export const bindRun = (
  ctx: SdkContext,
): (<A, E>(effect: Effect.Effect<A, E, SdkServices>) => Promise<A>) => {
  const trace = captureTrace(ctx);
  return (effect) => ctx.runtime.run(effect, trace);
};

/** A trace that continues nothing: the call makes no spans and its request carries no trace header. */
const NO_TRACE: CallerTrace = { parent: undefined, tracer: undefined, tracestate: undefined };

/**
 * The calls of a loop that polls until something ends (a run, a session's output), which may last
 * as long as an agent does. Only the calls the loop makes in the caller's name join the caller's
 * trace (a first read, a final drain, what is read once it ended); the polls between join none.
 */
export interface Polling {
  /** The caller's trace, for a request the loop makes outside the runtime (its SSE stream). */
  readonly trace: CallerTrace | undefined;
  /** A call in the caller's trace: a read the caller is waiting on, not a poll. */
  readonly run: <A, E>(effect: Effect.Effect<A, E, SdkServices>) => Promise<A>;
  /**
   * A poll, in no trace: its request starts a short trace of its own on the server, rather than
   * growing the caller's trace by a few spans every half second for as long as the loop runs.
   */
  readonly poll: <A, E>(effect: Effect.Effect<A, E, SdkServices>) => Promise<A>;
}

/** {@link Polling} bound to the caller's trace captured now. */
export const bindPolling = (ctx: SdkContext): Polling => {
  const trace = captureTrace(ctx);
  return {
    trace,
    run: (effect) => ctx.runtime.run(effect, trace),
    poll: (effect) => ctx.runtime.run(effect, NO_TRACE),
  };
};

/** An AsyncIterable whose iteration rejects — for surface that is typed now but not yet implemented. */
export const notImplementedAsyncIterable = <A>(
  operation: string,
  error: Error,
): AsyncIterable<A> => ({
  [Symbol.asyncIterator]() {
    return {
      next: () => Promise.reject(error),
      return: () => Promise.resolve({ done: true as const, value: undefined }),
    };
  },
});
