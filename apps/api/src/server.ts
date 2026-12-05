import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  type CredentialCipherError,
  CredentialCipherUnconfigured,
  credentialCipherLayer,
} from "@sealant/credentials";
import {
  ControlPlaneDataAccessLive,
  ControlPlaneEventBusLayer,
  SealantDBLive,
  workspaceEgressRepoLayer,
} from "@sealant/db";
import {
  bundledRelease,
  describeSetting,
  observabilitySettingFromEnv,
  processObservedLive,
  UntracedProbesLive,
  withSentryTraceFallback,
} from "@sealant/observability";
import {
  GitHubSourceIntegrationConfig,
  GitHubSourceIntegrationLayer,
} from "@sealant/source-integrations";
import {
  InlineByteaArtifactStoreLive,
  PostgresTelemetrySinkLive,
  TelemetryQueryLive,
} from "@sealant/telemetry";
import { urlForDisplay } from "@sealant/validators/url-for-display";
import {
  DaemonConnections,
  SealantRuntimeControlLive,
  BoatRunControlLayer,
  BoatRunControlSettings,
  boatProviderFromEnv,
} from "@sealant/workspaces";
import { Config, Effect, Layer, Option, Redacted, Runtime, Schema } from "effect";
import { type HttpServerError, HttpMiddleware, HttpRouter, HttpServerResponse } from "effect/http";
import type { SqlError } from "effect/sql/SqlError";

import { ControlPlaneHttpApiLayer } from "./routes/control-plane.http-api.js";
import { ControlPlaneEventsRoute } from "./routes/events/events.sse.js";
import { InferenceEngineLive } from "./routes/inference/claude-engine.js";
import { CodexInferenceEngineLive } from "./routes/inference/codex-engine.js";
import { ResourceInstanceBackupRoute } from "./routes/resource-domains/resource-instances.backup.js";
import { ResourceInstanceExecRoute } from "./routes/resource-domains/resource-instances.exec.js";
import { SessionOutputStreamRoute } from "./routes/sessions/sessions.sse.js";
import { SessionAttachRoute } from "./routes/sessions/sessions.ws.js";
import { parseAllowedCaptureOrigins } from "./routes/workspaces/credential-destinations.js";
import { captureUpgradeHeads } from "./routes/workspaces/forward-upgrade.js";
import { WorkspaceForwardV2Route } from "./routes/workspaces/workspaces.forward-v2.js";
import { WorkspaceForwardRoute } from "./routes/workspaces/workspaces.ws.js";
import { env } from "./runtime-env.js";
import { budgetLimits } from "./services/budget-limits.js";
import { budgetsOff, makeRateWindow } from "./services/budgets.js";
import { CodexApiKeyConversionLive } from "./services/codex-api-key-conversion.js";
import { ConnectedAccountDefaultsBackfillLive } from "./services/connected-account-defaults-backfill.js";
import { ControlPlaneCapabilitiesLive } from "./services/control-plane-capabilities.js";
import { ResourceRuntimeHostLive } from "./services/resource-runtime.js";
import {
  authPosture,
  resolveAuthPosture,
  servicePrincipalMiddleware,
  servicePrincipals,
} from "./services/service-principals.js";

/**
 * Parse `CORS_ALLOWED_ORIGINS` from env into a normalized set.
 *
 * We keep this logic local to startup because it is static process config,
 * not request-scoped behavior.
 */
const parseAllowedOrigins = (value: string): Set<string> => {
  return new Set(
    value
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
};

/**
 * We support two CORS modes:
 * - wildcard `*` means allow everything
 * - explicit list means allow only configured origins
 */
const allowAllOrigins = env.CORS_ALLOWED_ORIGINS.trim() === "*";
const allowedOrigins = parseAllowedOrigins(env.CORS_ALLOWED_ORIGINS);

/**
 * Database client layer (low-level):
 *
 * - `PgClient.layer(...)` builds the Postgres client/pool from runtime config.
 * - `SealantDBLive` builds our typed SQL DB service on top of that client.
 *
 * Lifecycle note:
 * This layer is allocated once at process startup and shared across requests.
 * It is not recreated per request.
 */
const pgClientLayer = PgClient.layerConfig({ url: Config.Redacted("DATABASE_URL") });
const databaseClientLayer = SealantDBLive.pipe(Layer.provide(pgClientLayer));

/**
 * Control-plane events (`GET /v1/events`): one LISTEN for the whole process, holding one pooled
 * connection, shared by every stream. Built once with the server, never per request.
 */
const controlPlaneEventBusLayer = ControlPlaneEventBusLayer.layer.pipe(
  Layer.provide(pgClientLayer),
);

/**
 * Repository layer (domain-level):
 *
 * `ControlPlaneDataAccessLive` is a ready-made composition exported by `@sealant/db`.
 * It merges all repository services needed across control-plane route domains.
 *
 * This is the "sane default" composition point so app code stays minimal. The workspace egress
 * store (network policies, revocations, per-run proxies) is merged beside it.
 */
const databaseLayer = Layer.merge(ControlPlaneDataAccessLive, workspaceEgressRepoLayer).pipe(
  Layer.provide(databaseClientLayer),
);

/**
 * Source integration layer:
 *
 * This binds GitHub integration capabilities (API + app auth + webhook verification)
 * from process env into an Effect service.
 */
const sourceIntegrationLayer = GitHubSourceIntegrationLayer.layer.pipe(
  Layer.provide(
    Layer.succeed(GitHubSourceIntegrationConfig, {
      apiBaseUrl: env.GITHUB_API_BASE_URL,
      ...(env.GITHUB_APP_ID === undefined ? {} : { appId: env.GITHUB_APP_ID }),
      ...(env.GITHUB_APP_PRIVATE_KEY === undefined
        ? {}
        : { privateKey: env.GITHUB_APP_PRIVATE_KEY }),
      ...(env.GITHUB_APP_WEBHOOK_SECRET === undefined
        ? {}
        : { webhookSecret: env.GITHUB_APP_WEBHOOK_SECRET }),
    }),
  ),
);

/**
 * Request-scoped dependency layer:
 *
 * Domain handlers depend on the repository/integration/capability services. In
 * Effect 4 these surface as request-level requirements on the API layer, so we
 * provide them with `HttpRouter.provideRequest(...)` below rather than at layer
 * construction time.
 *
 * The services below are built over `databaseLayer`, and the repositories it holds are merged into
 * the request services with `Layer.provideMerge`, because the contract handlers and the raw routes
 * yield those repositories themselves. `databaseLayer` hides the SQL client (`SealantDB`,
 * `PgClient`); nothing a handler yields reaches it.
 */
/**
 * Telemetry read layer:
 *
 * `TelemetryQuery` folds the append-only telemetry log into the run record (timeline, byte-exact
 * scrollback, loss report) for the runs handlers. It needs `SealantDB` and an `ArtifactStore`; both
 * are provided here over the same Postgres client so the layer is self-contained when merged in.
 */
const telemetryQueryLayer = TelemetryQueryLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      databaseClientLayer,
      InlineByteaArtifactStoreLive.pipe(Layer.provide(databaseClientLayer)),
    ),
  ),
);

/**
 * Telemetry write layer:
 *
 * An exec run in its request records its processes into the telemetry log, as the worker does,
 * over the same Postgres client and artifact store as the read layer.
 */
const telemetrySinkLayer = PostgresTelemetrySinkLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      databaseClientLayer,
      InlineByteaArtifactStoreLive.pipe(Layer.provide(databaseClientLayer)),
    ),
  ),
);

/**
 * Credential cipher layer:
 *
 * Seals connected-account payloads, secretEnv and other secrets at rest (AES-256-GCM, key from
 * `SEALANT_CREDENTIALS_KEY`). The key is optional: without it the cipher refuses every call, so a
 * route that forgets to check for the key fails closed instead of sealing under a key anyone knows.
 * A configured key that is not 32 random bytes stops startup.
 */
const credentialCipher = Layer.unwrap(
  Effect.map(Config.option(Config.Redacted("SEALANT_CREDENTIALS_KEY")), (key) =>
    Option.isNone(key)
      ? CredentialCipherUnconfigured
      : credentialCipherLayer({ key: Redacted.value(key.value).trim() }),
  ),
);

/**
 * Boat control layer:
 *
 * Built wherever the API can open sealed Boat keys (`SEALANT_CREDENTIALS_KEY`), the way it holds
 * AWS credentials for MicroVM. Each control connection to a Boat run (sessions, credential pushes)
 * reads the run's sealed bearer and reuses the hosted cookie Boat gave it in the last minute, or
 * asks Boat for one, with the key of the Boat account the run was created under: the env key for
 * the default account, a stored account's own key otherwise. An install with no env key still
 * reaches its stored accounts' runs.
 */
const boatProvider = boatProviderFromEnv(env);
const boatControlLayer =
  env.SEALANT_CREDENTIALS_KEY === undefined
    ? Layer.empty
    : BoatRunControlLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            databaseClientLayer,
            credentialCipher,
            Layer.succeed(
              BoatRunControlSettings,
              boatProvider === undefined ? {} : { defaultAccount: boatProvider },
            ),
          ),
        ),
      );

/**
 * Warm daemon connections for the short control calls (session input, resize, signal, close, a
 * bind, a capture re-plan): a few per daemon, closed after a minute idle. Built once with the
 * request services, so every route group shares one pool per daemon.
 */
const DaemonConnectionsLayer: Layer.Layer<DaemonConnections> = DaemonConnections.layer.pipe(
  Layer.provide(SealantRuntimeControlLive),
);

/** The startup line the request services log when built; the root's build test counts it. */
export const REQUEST_SERVICES_READY = "[api] request services ready";

/**
 * Every service the handlers and raw routes yield per request, built once per process. It needs
 * nothing from outside: its services, its infrastructure and its configuration are all here.
 */
export const RequestServicesLayer = Layer.satisfiesServicesType<never>()(
  Layer.mergeAll(
    sourceIntegrationLayer,
    ControlPlaneCapabilitiesLive,
    telemetryQueryLayer,
    telemetrySinkLayer,
    credentialCipher,
    boatControlLayer,
    // Daemon control-channel access. The short calls borrow from `DaemonConnectionsLayer`; what
    // reads events or holds a stream (an exec's recording, an attach, a forward) connects itself.
    SealantRuntimeControlLive,
    DaemonConnectionsLayer,
    // Built once per process with these services: its open exchanges and idle sweeper live in
    // this layer's scope and end when it closes.
    InferenceEngineLive,
    // The codex engine is stateless (tool-less v1: every exchange settles in one spawn).
    CodexInferenceEngineLive,
    // Resource instances run on this process's Docker host (or refuse by the runtime's name).
    ResourceRuntimeHostLive.pipe(Layer.provide([databaseLayer, credentialCipher])),
    // Session creation waits on the recorder's `run.recording` event.
    controlPlaneEventBusLayer,
    // Said once per build of these services: once per process.
    Layer.effectDiscard(Effect.logInfo(REQUEST_SERVICES_READY)),
    // Merged, not only provided: the handlers yield the repositories (see above).
  ).pipe(Layer.provideMerge(databaseLayer)),
);

/**
 * sealant API layer:
 *
 * `ControlPlaneHttpApiLayer` is the `HttpApiBuilder.layer(...)` layer for our
 * contract-first control-plane API implementation, registered against the request
 * router and serving `/openapi.json` derived from the same `HttpApi` contract. Its handlers'
 * request-scoped dependencies are provided with the raw routes' below, in one `provideRequest`.
 */
const apiLayer = ControlPlaneHttpApiLayer;

/**
 * Human docs layer.
 *
 * Serves a Scalar API reference at `/docs` for the same `/openapi.json` the contract already
 * publishes. Deliberately not `HttpApiScalar.layer`: that module carries the 6 MiB Scalar
 * browser bundle as a string constant, and because it is reached through the
 * `effect/http-api` namespace it survives tree-shaking even when only the CDN variant is
 * used, so every API process would keep it resident for a page almost nobody opens. The viewer
 * loads from jsDelivr instead.
 */
const scalarVersion = "1.43.5";
const scalarConfig = JSON.stringify({
  _integration: "html",
  url: "/openapi.json",
  theme: "saturn",
  layout: "classic",
  darkMode: true,
  defaultOpenAllTags: false,
}).replaceAll("<", "\\u003c");
const docsHtml = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Sealant Control Plane API</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <div id="api-reference-container"></div>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@${scalarVersion}/dist/browser/standalone.min.js" crossorigin></script>
    <script>
      window.Scalar.createApiReference(document.getElementById("api-reference-container"), ${scalarConfig});
    </script>
  </body>
</html>
`;
const docsLayer = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    yield* router.add("GET", "/docs", Effect.succeed(HttpServerResponse.html(docsHtml)));
  }),
);

/**
 * CORS transport middleware.
 *
 * This runs at HTTP transport level, not inside domain handlers.
 */
const corsMiddleware = HttpMiddleware.cors({
  allowedOrigins: (origin) => {
    // Explicit wildcard support for local/dev and trusted edge deployments.
    if (allowAllOrigins) {
      return true;
    }

    // Non-browser / missing-origin requests should still pass.
    if (typeof origin !== "string" || origin.length === 0) {
      return true;
    }

    // Browser requests are constrained to configured origin allowlist.
    return allowedOrigins.has(origin);
  },
  allowedMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "content-type",
    "authorization",
    "idempotency-key",
    "x-sealant-gateway-token",
    "x-sealant-request-priority",
    // Trace context from browser callers (Sentry's browser SDK sends W3C and its own headers).
    "traceparent",
    "tracestate",
    "baggage",
    "sentry-trace",
  ],
  exposedHeaders: ["location", "retry-after"],
  maxAge: 86_400,
});

/** The raw streaming routes (outside the schema-derived contract): the SSE session-output tail. */
const sseLayer = SessionOutputStreamRoute;

/** The control-plane events stream (events.sse.ts), over the process's one event bus. */
const eventsLayer = ControlPlaneEventsRoute.pipe(Layer.provide(controlPlaneEventBusLayer));

/** The WS terminal data plane (sessions.ws.ts): auth once, one held daemon connection. */
const wsLayer = SessionAttachRoute;

/** The WS port-forward data plane (workspaces.ws.ts): raw bytes to an in-workspace port. */
const forwardLayer = Layer.mergeAll(WorkspaceForwardRoute, WorkspaceForwardV2Route);

/** The raw resource instance exec (resource-instances.exec.ts): stdin streamed into the instance. */
const resourceExecLayer = Layer.merge(ResourceInstanceExecRoute, ResourceInstanceBackupRoute);

/**
 * Every route group that reaches the request services, given them by ONE `provideRequest`: its
 * middleware builds `RequestServicesLayer` once, so the contract handlers, the SSE and WebSocket
 * routes, the forwards and the resource exec share one instance of every repository, client, bus,
 * Boat control runtime and resource runtime host. (Five calls built five copies of everything not
 * already in the root memo map.) `RequestServicesLayer` is also provided at the root below, so it
 * is built in the root memo map, before the routes, beside the startup layers that share its pool.
 */
const RequestRoutesLayer = Layer.mergeAll(
  apiLayer,
  sseLayer,
  wsLayer,
  forwardLayer,
  resourceExecLayer,
).pipe(HttpRouter.provideRequest(RequestServicesLayer));

const appLayer = Layer.mergeAll(RequestRoutesLayer, eventsLayer, docsLayer);

/**
 * Server layer.
 *
 * `HttpRouter.serve(...)` converts the router app layer graph into an HTTP app
 * and applies transport-level CORS middleware.
 * `NodeHttpServer.layer(...)` binds that app to a real Node HTTP server.
 *
 * Lifecycle reminder:
 * The full layer graph is initialized once when `Layer.launch(serverLayer)` runs.
 */
/**
 * Authentication gate (services/service-principals.ts). Runs INSIDE cors so preflights and the
 * 401 itself carry CORS headers. Without service keys the process has already refused to start,
 * unless the development exception made it open (`resolveAuthPosture`).
 */
/** EX_CONFIG from sysexits(3): the process was started with configuration it refuses. */
const EX_CONFIG = 78;

/** The API refuses to start with this configuration; `runMain` exits with code 78. */
export class ApiStartupError extends Schema.TaggedError<ApiStartupError>()("ApiStartupError", {
  message: Schema.String,
}) {
  readonly [Runtime.errorExitCode] = EX_CONFIG;
}

/**
 * What the API refuses to start with, checked when the server layer is built (never at import):
 * malformed capture origins, and an authentication posture that is not allowed (no service keys
 * outside the development exception, `resolveAuthPosture`). Read through `Config`, so a test
 * gives its own provider.
 */
export const StartupChecksLayer: Layer.Layer<never, ApiStartupError | Config.ConfigError> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const captureEndpoints = yield* Config.option(
        Config.String("SEALANT_CAPTURE_ALLOWED_ENDPOINTS"),
      );
      if (parseAllowedCaptureOrigins(Option.getOrUndefined(captureEndpoints)) === null) {
        return yield* new ApiStartupError({
          message:
            "SEALANT_CAPTURE_ALLOWED_ENDPOINTS must be comma-separated http(s) origins with no path.",
        });
      }
      const posture = resolveAuthPosture({
        serviceKeys: Option.getOrUndefined(
          yield* Config.option(Config.String("SEALANT_SERVICE_KEYS")),
        ),
        nodeEnv: yield* Config.Literals(["development", "test", "production"], "NODE_ENV").pipe(
          Config.withDefault("development" as const),
        ),
        allowOpenApi: yield* Config.Boolean("SEALANT_ALLOW_OPEN_API").pipe(
          Config.withDefault(false),
        ),
      });
      if (posture.kind === "refused")
        return yield* new ApiStartupError({ message: posture.message });
    }),
  );

const authGate = servicePrincipalMiddleware(
  servicePrincipals,
  env.WORKSPACE_SSH_GATEWAY_TOKEN?.trim(),
  {
    window: makeRateWindow(),
    requestsPerMinute: budgetLimits.principalRequestsPerMinute,
    ownerRequestsPerMinute: budgetLimits.serviceOwnerRequestsPerMinute,
    unownedRequestsPerMinute: budgetLimits.serviceUnownedRequestsPerMinute,
    interactiveReservePercent: env.SEALANT_BUDGET_REQUEST_INTERACTIVE_RESERVE_PERCENT,
  },
);

/**
 * Where this process's spans, logs and errors go: off unless `SENTRY_DSN` is set
 * (@sealant/observability).
 */
const observability = observabilitySettingFromEnv(process.env, {
  serviceName: "sealant-api",
  buildRelease: bundledRelease(),
});

/** Startup diagnostics for operational visibility, logged once the server layer is built. */
const StartupLogLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const databaseUrl = new URL(Redacted.value(yield* Config.Redacted("DATABASE_URL")));
    yield* Effect.logInfo(
      `[api] database: ${databaseUrl.protocol}//${databaseUrl.host}${databaseUrl.pathname}`,
    );
    yield* Effect.logInfo(`[api] ${describeSetting(observability)}`);
    yield* Effect.logInfo(`[api] repology endpoint: ${urlForDisplay(env.REPOLOGY_API_BASE_URL)}`);
    yield* Effect.logInfo(
      authPosture.kind === "closed"
        ? "[api] authentication: service keys required on /v1"
        : "[api] authentication: OPEN (SEALANT_ALLOW_OPEN_API, development only) — every /v1 route is served without a credential; keep this API on loopback",
    );
    const budgetsTurnedOff = budgetsOff(budgetLimits);
    yield* Effect.logInfo(
      budgetsTurnedOff.length === 0
        ? "[api] budgets: all set"
        : `[api] budgets: off for ${budgetsTurnedOff.join(", ")} (0 = no limit)`,
    );
    if (!env.SEALANT_REQUIRE_OWNER_SCOPE) {
      yield* Effect.logWarning(
        "[api] owner scope: NOT REQUIRED (SEALANT_REQUIRE_OWNER_SCOPE=false) — reads and updates that name no owner are served unscoped; for one rollout only",
      );
    }
  }),
);

// What the server observes (request spans, logs, error reports) holds credentials: the browser
// routes take their bearer as `?token=`, headers carry others, HTTP errors quote and hold their
// request. Observers receive plain, redacted data only (the credential redaction in
// @sealant/observability), and the exporters sit beneath that redaction. It is provided last, so
// the startup layers (which read sealed credentials) are beneath it.
/** Why the API did not start; each is reported once and exits the process non-zero. */
export type ServerStartupError =
  | ApiStartupError
  | Config.ConfigError
  | CredentialCipherError
  | HttpServerError.ServeError
  | SqlError;

/**
 * The served routes, with the request services built once beneath them, over whichever
 * `HttpServer` the caller provides: the root's open form, which its build test serves on a test
 * server. The request services are provided here, in the root memo map, before the routes: the
 * routes' one `provideRequest` builds in a child map that reads through to this one, so it finds
 * every request service already built.
 */
export const ServedAppLayer = HttpRouter.serve(appLayer, {
  middleware: (app) => corsMiddleware(authGate(app)),
}).pipe(Layer.provide(RequestServicesLayer));

const HttpServerLayer = Layer.unwrap(
  Effect.map(Config.Port("PORT").pipe(Config.withDefault(4000)), (port) =>
    NodeHttpServer.layer(() => withSentryTraceFallback(captureUpgradeHeads(createServer())), {
      port,
    }),
  ),
);

export const ServerLayer: Layer.Layer<never, ServerStartupError> = ServedAppLayer.pipe(
  Layer.provide(HttpServerLayer),
  Layer.provide(ConnectedAccountDefaultsBackfillLive.pipe(Layer.provide(databaseLayer))),
  Layer.provide(
    CodexApiKeyConversionLive.pipe(Layer.provide(Layer.merge(databaseLayer, credentialCipher))),
  ),
  // Health and readiness polls start no trace of their own (one would land in Sentry per poll).
  Layer.provide(UntracedProbesLive),
  Layer.provide(StartupLogLayer),
  Layer.provide(StartupChecksLayer),
  Layer.provide(processObservedLive(observability)),
);
