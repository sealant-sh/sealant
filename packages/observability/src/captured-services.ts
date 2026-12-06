import { Context, Effect, Layer, References, Scope, Tracer } from "effect";

/** `R` without the fiber's own entries; a set of services names none of them, so it is `R`. */
export type Services<R> = Exclude<R, Scope.Scope | Layer.CurrentMemoMap | Tracer.ParentSpan>;

/**
 * The services of a context captured once (`yield* Effect.context<R>()` in a layer's `make`),
 * without what belongs to the fiber that captured it: its scope, its layer memo map, its parent
 * span and its log annotations, spans and stack frame. `Effect.provideContext` merges a context
 * over the caller's, so a context captured whole and provided later swaps the caller's scope for
 * the layer's (a resource the call acquires is then released only with the process) and drops the
 * caller's span and annotations (SLNT-1547).
 */
export const servicesOf = <R>(context: Context.Context<R>): Context.Context<Services<R>> =>
  Context.omit(
    Scope.Scope,
    Layer.CurrentMemoMap,
    Tracer.ParentSpan,
    References.CurrentLogAnnotations,
    References.CurrentLogSpans,
    References.CurrentStackFrame,
  )(context);

/** `Effect.context<R>()` with only its services: {@link servicesOf}. */
export const captureServices = <R>(): Effect.Effect<Context.Context<Services<R>>, never, R> =>
  Effect.map(Effect.context<R>(), servicesOf);
