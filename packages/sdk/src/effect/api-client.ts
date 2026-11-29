/**
 * The control-plane wire client — DERIVED, never hand-written.
 *
 * `HttpApiClient.make(ControlPlaneAPI)` generates a fully-typed client directly from the
 * `@sealant/api-contracts` Effect `HttpApi` definition (the single source of truth): requests are
 * encoded and responses decoded by the SAME `Schema`s, and the typed error channel carries the same
 * `TaggedError`s the server declares. No codegen step, no generated artifact, no drift — change the
 * contract and these call sites move with it. (OpenAPI/`buf generate` is reserved for non-TypeScript
 * clients, per SEALANT-PLAN §8.)
 *
 * The client is built over whatever `HttpClient` the composition root provides (`FetchHttpClient`,
 * a platform client, a test client), so an Effect app's own middleware, tracer and test doubles see
 * every request the SDK makes.
 */
import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Context, Effect, Layer, Option, Redacted } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";

import type { SealantInternalConfig } from "../internal/config.js";
import type { SealantConfig as PublicSealantConfig } from "../types.js";
import { SealantConfig } from "./config.js";
import { RequestPriority, type RequestPriorityLevel } from "./context.js";
import { withHttpRetryMiddleware } from "./retry-middleware.js";
import { CallerTraceState, DirectTraceparent, endpointRoutes, instrumentClient } from "./trace.js";

/**
 * An operation's own priority, used when the caller set none: session controls provide
 * `interactive`. Providing it never changes concurrent requests.
 */
export const CurrentRequestPriority = Context.Reference<RequestPriorityLevel | undefined>(
  "@sealant/sdk/CurrentRequestPriority",
  { defaultValue: () => undefined },
);

/**
 * A host that is not Effect resolves its priority at each dispatch (the Promise facade's
 * `requestPriority`, read from its own request context). Read once, when the client is built.
 */
export const HostRequestPriority = Context.Reference<PublicSealantConfig["requestPriority"]>(
  "@sealant/sdk/HostRequestPriority",
  { defaultValue: () => undefined },
);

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

const makeControlPlaneClient = Effect.gen(function* () {
  const config = yield* SealantConfig;
  const host = yield* HostRequestPriority;
  const client = yield* HttpApiClient.make(ControlPlaneAPI, {
    baseUrl: config.baseUrl,
    transformClient: (http: HttpClient.HttpClient) =>
      withHttpRetryMiddleware(HttpClient.mapRequestEffect(http, authorize(config, host))),
  });
  return instrumentClient(client, CONTROL_PLANE_ROUTES);
});

/** The fully-typed control-plane client, derived from the `@sealant/api-contracts` HttpApi. */
export type ControlPlaneClient = Effect.Success<typeof makeControlPlaneClient>;

export class SealantApiClient extends Context.Service<SealantApiClient, ControlPlaneClient>()(
  "@sealant/sdk/SealantApiClient",
) {
  /** The client over the `HttpClient` the composition root provides. */
  static readonly layer: Layer.Layer<
    SealantApiClient,
    never,
    SealantConfig | HttpClient.HttpClient
  > = Layer.effect(SealantApiClient, makeControlPlaneClient);
}

/** `SealantConfig` from the Promise facade's resolved config. */
export const sealantConfigFrom = (config: SealantInternalConfig): Layer.Layer<SealantConfig> =>
  SealantConfig.layer({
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
 * optional bearer token: the Promise facade's form. An Effect app provides `SealantApiClient.layer`
 * its own `SealantConfig` and `HttpClient` instead.
 */
export const sealantApiClientLayer = (
  config: SealantInternalConfig,
): Layer.Layer<SealantApiClient> =>
  SealantApiClient.layer.pipe(
    Layer.provide([
      sealantConfigFrom(config),
      fetchHttpClientFrom(config),
      Layer.succeed(HostRequestPriority, config.requestPriority),
    ]),
  );
