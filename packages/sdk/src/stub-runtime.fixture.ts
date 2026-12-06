/**
 * A facade runtime over a stub contract client, for tests that drive the facade without an API:
 * no push channel (every wait reads on its poll, as against a control plane without
 * `GET /v1/events`), failures mapped to `SealantError`s and an abort to its reason as the real
 * runtime maps them, and the monotonic clock read from `performance.now()` at each call, so fake
 * timers move it.
 */
import { Cause, Clock, Effect, Exit, Layer, type Stream } from "effect";

import * as SealantApiClientLayer from "./effect/api-client/layer.js";
import { type ControlPlaneClient, SealantApiClient } from "./effect/api-client/service.js";
import { layerPolling } from "./effect/events/layer.js";
import { iterateOn, type SdkRuntime, type SdkServices } from "./effect/runtime.js";
import { WebSocketConstructorLayer } from "./effect/websocket.js";
import { resolveInternalConfig } from "./internal/config.js";
import { toSealantError } from "./internal/map-error.js";


/** Effect's default clock reads `process.hrtime` captured at import, which fake timers never move. */
const monotonicTimeNanosUnsafe = () => BigInt(Math.round(performance.now() * 1_000_000));

const processClock = Effect.map(Clock.Clock, (clock): Clock.Clock => {
  return {
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
    currentTimeMillis: clock.currentTimeMillis,
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    currentTimeNanos: clock.currentTimeNanos,
    monotonicTimeNanosUnsafe,
    monotonicTimeNanos: Effect.sync(monotonicTimeNanosUnsafe),
    sleep: (duration) => clock.sleep(duration),
  };
});

/**
 * `options.ownerUserId` is the configured owner the runtime's effects act for, as a real runtime
 * takes it from the facade's own config; default the SDK's.
 */
export const stubRuntime = (
  client: ControlPlaneClient,
  options: { readonly ownerUserId?: string } = {},
): SdkRuntime => {
  const services: Layer.Layer<SdkServices> = Layer.mergeAll(
    Layer.succeed(SealantApiClient, client),
    layerPolling,
    SealantApiClientLayer.sealantConfigFrom(
      resolveInternalConfig({
        baseUrl: "http://stub.invalid",
        ...(options.ownerUserId === undefined ? {} : { ownerUserId: options.ownerUserId }),
      }),
    ),
    WebSocketConstructorLayer,
  );
  const provide = <A, E>(effect: Effect.Effect<A, E, SdkServices>) =>
    Effect.flatMap(processClock, (clock) =>
      effect.pipe(Effect.provide(services), Effect.provideService(Clock.Clock, clock)),
    );
  return {
    run: async <A, E>(
      effect: Effect.Effect<A, E, SdkServices>,
      _trace?: unknown,
      signal?: AbortSignal,
    ): Promise<A> => {
      const exit = await Effect.runPromiseExit(
        provide(effect),
        signal === undefined ? undefined : { signal },
      );
      if (Exit.isSuccess(exit)) return exit.value;
      // As the real runtime: an aborted call rejects with the signal's reason.
      if (signal?.aborted === true && Cause.hasInterruptsOnly(exit.cause)) throw signal.reason;
      throw toSealantError(Cause.squash(exit.cause));
    },
    iterate: <A, E>(stream: Stream.Stream<A, E, SdkServices>): AsyncIterable<A> =>
      iterateOn(() => Effect.runPromise(Layer.build(services).pipe(Effect.scoped)), stream),
    dispose: () => Promise.resolve(),
  };
};
