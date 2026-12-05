import type { Effect } from "effect";

/**
 * Runs an effect for Promise code (a runtime adapter, a resource runtime, a store), on the services
 * and observers of the Effect code that built that Promise code: its owner captures its context
 * once, as it is built (`yield* FiberSet.makeRuntimePromise<R>()`, whose fibers its scope ends),
 * and hands the runner in. Promise code never starts an Effect program of its own, which would run
 * on an empty context with no spans, logger or services.
 *
 * With `signal`, aborting it interrupts the effect.
 */
export type EffectRunner<R = never> = <A, E>(
  effect: Effect.Effect<A, E, R>,
  options?: { readonly signal?: AbortSignal | undefined },
) => Promise<A>;
