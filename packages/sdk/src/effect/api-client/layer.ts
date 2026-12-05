/**
 * The contract client's layers: `layer` over the `HttpClient` and `SealantConfig` the composition
 * root provides, and `layerFromInternalConfig`, the Promise facade's form over fetch.
 */
import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Effect, Layer, Option, Redacted } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";

import type { SealantInternalConfig } from "../../internal/config.js";
import type { SealantConfig as PublicSealantConfig } from "../../types.js";
import * as SealantConfigLayer from "../config/layer.js";
import { SealantConfig } from "../config/service.js";
import { RequestPriority, type RequestPriorityLevel } from "../context.js";
import { withHttpRetryMiddleware } from "../retry-middleware.js";
import { CallerTraceState, DirectTraceparent, endpointRoutes, instrumentClient } from "../trace.js";
import { CurrentRequestPriority, HostRequestPriority, SealantApiClient } from "./service.js";

/**
 * The priority header's value: the caller's `RequestPriority`, else the host's, else the
 * operation's own, else `normal`.
 */
export const requestPriorityHeader = (
  caller: RequestPriorityLevel | undefined,
  host: PublicSealantConfig["requestPriority"],
  operation: RequestPriorityLevel | undefined,
): RequestPriorityLevel =>
  caller ?? (typeof host === "function" ? host() : host) ?? operation ?? "normal";

/**
 * The headers every request carries: its priority, the caller's trace when no exporting tracer
 * propagates it, and the API key. Read in the request's own fiber, so per-call references apply.
 */
export const authorize = (
  config: SealantConfig["Service"],
  host: PublicSealantConfig["requestPriority"],
) =>
  Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
    const caller = yield* RequestPriority;
    const operation = yield* CurrentRequestPriority;
    const traceparent = yield* DirectTraceparent;
    const tracestate = yield* CallerTraceState;
    const headed = HttpClientRequest.setHeaders(request, {
      "x-sealant-request-priority": requestPriorityHeader(caller, host, operation),
      // Effect's own propagation is off whenever `DirectTraceparent` is set, so this header is the
      // one that reaches the server.
      ...(traceparent === undefined ? {} : { traceparent }),
      ...(tracestate === undefined ? {} : { tracestate }),
    });
    return Option.match(config.apiKey, {
      onNone: () => headed,
      onSome: (key) => HttpClientRequest.bearerToken(headed, Redacted.value(key)),
    });
  });

const CONTROL_PLANE_ROUTES = endpointRoutes(ControlPlaneAPI);

export const make: Effect.Effect<
  SealantApiClient["Service"],
  never,
  SealantConfig | HttpClient.HttpClient
> = Effect.gen(function* () {
  const config = yield* SealantConfig;
  const host = yield* HostRequestPriority;
  const client = yield* HttpApiClient.make(ControlPlaneAPI, {
    baseUrl: config.baseUrl,
    transformClient: (http: HttpClient.HttpClient) =>
      withHttpRetryMiddleware(HttpClient.mapRequestEffect(http, authorize(config, host))),
  });
  return instrumentClient(client, CONTROL_PLANE_ROUTES);
});

/** The client over the `HttpClient` the composition root provides. */
export const layer: Layer.Layer<SealantApiClient, never, SealantConfig | HttpClient.HttpClient> =
  Layer.effect(SealantApiClient, make);

/** `SealantConfig` from the Promise facade's resolved config. */
export const sealantConfigFrom = (config: SealantInternalConfig): Layer.Layer<SealantConfig> =>
  SealantConfigLayer.layer({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey === undefined ? undefined : Redacted.make(config.apiKey),
    ownerUserId: config.hostLocal.ownerUserId,
    registryId: config.hostLocal.registryId,
  });

/** A fetch `HttpClient` over the configured `fetch`, else the global one. */
export const fetchHttpClientFrom = (
  config: SealantInternalConfig,
): Layer.Layer<HttpClient.HttpClient> =>
  config.fetch === undefined
    ? FetchHttpClient.layer
    : FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, config.fetch)));

/**
 * The client over a fetch `HttpClient` (the configured `fetch`, else the global one), with an
 * optional bearer token: the Promise facade's form. An Effect app provides `layer` its own
 * `SealantConfig` and `HttpClient` instead.
 */
export const layerFromInternalConfig: (
  config: SealantInternalConfig,
) => Layer.Layer<SealantApiClient> = (config) =>
  layer.pipe(
    Layer.provide([
      sealantConfigFrom(config),
      fetchHttpClientFrom(config),
      Layer.succeed(HostRequestPriority, config.requestPriority),
    ]),
  );
