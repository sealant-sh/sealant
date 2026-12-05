/**
 * The SDK runtime: the one bridge from the Promise facade to the Effect services.
 *
 * A `ManagedRuntime` over the SDK's layer, built lazily on the first call and once: the contract
 * client, the events channel and the services, over a fetch `HttpClient` (the configured `fetch`,
 * else the global one) and the global `WebSocket`. Every facade call runs one effect on it and
 * surfaces a plain `SealantError` (the typed failure is squashed and mapped here). A call given an
 * `AbortSignal` is interrupted when it aborts and rejects with the signal's reason. `dispose()`
 * interrupts every call still running, then releases the layer.
 */
import { Cause, type Context, type Effect, Exit, Layer, ManagedRuntime, Stream } from "effect";
import type { Socket } from "effect/socket";

import type { SealantInternalConfig } from "../internal/config.js";
import { toSealantError } from "../internal/map-error.js";
import * as SealantApiClientLayer from "./api-client/layer.js";
import { HostRequestPriority } from "./api-client/service.js";
import type { SealantApiClient } from "./api-client/service.js";
import type { SealantConfig } from "./config/service.js";
import type { SealantEvents } from "./events/service.js";
import { SealantLayerNoInfra, type SealantServices } from "./sealant-layer.js";
import { captureCallerTrace, continueCallerTrace, type CallerTrace } from "./trace.js";
import { WebSocketConstructorLayer } from "./websocket.js";

/**
 * Services the facade's effects may require: the contract client, the events channel the waits
 * are woken by, the config they read the owner from, and the attach socket's constructor.
 */
export type SdkServices =
  | SealantApiClient
  | SealantEvents
  | SealantConfig
  | Socket.WebSocketConstructor;

export interface SdkRuntime {
  /**
   * Provide the app context and run an operation effect, surfacing plain `SealantError`s. The
   * effect continues `trace` when given, else the caller's trace captured when `run` is called
   * (see `captureCallerTrace`), and is interrupted when `signal` aborts, rejecting with
   * `signal.reason`.
   */
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, SdkServices>,
    trace?: CallerTrace,
    signal?: AbortSignal,
  ) => Promise<A>;
  /**
   * The stream as an async iterable on the runtime, failing with plain `SealantError`s. Breaking
   * out of the loop interrupts the stream.
   */
  readonly iterate: <A, E>(stream: Stream.Stream<A, E, SdkServices>) => AsyncIterable<A>;
  /** Interrupt every call still running and release the layer. Idempotent. */
  readonly dispose: () => Promise<void>;
}

/** The SDK's layer over the facade's resolved config, with its config in the context too. */
export const sdkLayer: (
  config: SealantInternalConfig,
) => Layer.Layer<SealantServices | SdkServices> = (config) =>
  SealantLayerNoInfra.pipe(
    Layer.provide([
      SealantApiClientLayer.fetchHttpClientFrom(config),
      Layer.succeed(HostRequestPriority, config.requestPriority),
    ]),
    // Merged, not only provided: the facade's effects yield `SealantConfig` (the owner) and the
    // attach socket's `WebSocketConstructor` themselves (`SdkServices`).
    Layer.provideMerge(
      Layer.merge(SealantApiClientLayer.sealantConfigFrom(config), WebSocketConstructorLayer),
    ),
  );

/**
 * `stream` as an async iterable over the context `context` resolves (a runtime's, built on the
 * first `next`), its failures mapped to plain `SealantError`s.
 */
export const iterateOn = <A, E, R>(
  context: () => Promise<Context.Context<R>>,
  stream: Stream.Stream<A, E, R>,
): AsyncIterable<A> => ({
  [Symbol.asyncIterator]: () => {
    let iterator: AsyncIterator<A> | undefined;
    const started = async (): Promise<AsyncIterator<A>> => {
      iterator ??= Stream.toAsyncIterableWith(
        stream.pipe(Stream.mapError(toSealantError)),
        await context(),
      )[Symbol.asyncIterator]();
      return iterator;
    };
    return {
      next: async () => (await started()).next(),
      return: async () =>
        iterator?.return === undefined
          ? { done: true, value: undefined }
          : iterator.return(undefined),
    };
  },
});

export const makeSdkRuntime = (config: SealantInternalConfig): SdkRuntime => {
  const runtime = ManagedRuntime.make(sdkLayer(config));

  const runTraced = async <A, E>(
    effect: Effect.Effect<A, E, SdkServices>,
    trace: CallerTrace | undefined,
    signal: AbortSignal | undefined,
  ): Promise<A> => {
    const exit = await runtime.runPromiseExit(
      effect.pipe(continueCallerTrace(trace)),
      signal === undefined ? undefined : { signal },
    );
    if (Exit.isSuccess(exit)) return exit.value;
    // Interrupted because the caller aborted: reject with the signal's reason, as `fetch` does,
    // so `error.name === "AbortError"` (or the caller's own reason) tells it apart from a failure.
    if (signal?.aborted === true && Cause.hasInterruptsOnly(exit.cause)) throw signal.reason;
    // Squash the Cause to its underlying failure/defect value, then map to a plain error.
    throw toSealantError(Cause.squash(exit.cause));
  };

  return {
    // Captured before the first `await`, while a calling Effect fiber is still current.
    run: (effect, trace, signal) =>
      runTraced(effect, trace ?? captureCallerTrace(config.traceContext), signal),
    iterate: (stream) => iterateOn(runtime.context, stream),
    dispose: () => runtime.dispose(),
  };
};
