import { Effect, type Context } from "effect";

/**
 * Runs an effect for a Promise subsystem that is not Effect yet, on the services its Effect-built
 * owner captured once (`yield* Effect.context<R>()`): the Boat HTTP client's wallet routing
 * (`StoredAccountApi`, which the image builder and the Boat harness drive as a Promise client) and
 * the resource runtimes' subnet pool (`ResourceSubnets`, deep in their `docker` CLI code). Nothing
 * else in the workspace runtime runs an effect for Promise code: the runtime adapters, their
 * seams and the worker's assembly are Effect throughout.
 */
export const hostBridge =
  <R>(context: Context.Context<R>) =>
  <A, E>(effect: Effect.Effect<A, E, R>): Promise<A> =>
    Effect.runPromiseWith(context)(effect);
