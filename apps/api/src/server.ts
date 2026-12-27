import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  type CredentialCipher,
  type CredentialCipherError,
  CredentialCipherLayer,
} from "@sealant/credentials";
import {
  type ControlPlaneDataAccess,
  ControlPlaneDataAccessLayer,
  type ControlPlaneEventBus,
  ControlPlaneEventBusLayer,
  SealantDBLayer,
  type WorkspaceEgressRepo,
  WorkspaceEgressRepoLayer,
  type BoatAccountStoreError,
} from "@sealant/db";
import { JobQueueLayer } from "@sealant/jobs";
import {
  bundledRelease,
  describeSetting,
  observabilitySettingConfig,
  ProcessObservedLayer,
  UntracedProbesLayer,
  withSentryTraceFallback,
} from "@sealant/observability";
import {
  GitHubSourceIntegrationConfig,
  GitHubSourceIntegrationLayer,
  type GitHubSourceIntegrationService,
} from "@sealant/source-integrations";
import {
  ArtifactStoreLayer,
  type TelemetryQuery,
  TelemetryQueryLayer,
  type TelemetrySink,
  TelemetrySinkLayer,
} from "@sealant/telemetry";
import { urlForDisplay } from "@sealant/validators/url-for-display";
import {
  BoatRunControlLayer,
  BoatRunControlSettings,
  boatProviderFromEnv,
  type DaemonConnections,
  DaemonConnectionsLayer,
  type NodeImageSource,
  NodeImageSourceLayer,
  NodeImageSourceRemote,
  type NodePairingService,
  NodePairingServiceLayer,
  type NodeWssHub,
  NodeWssHubLayer,
  layerUnavailableGateway,
  type PairedNodeResourceTunnelManager,
  PairedNodeResourceTunnelManagerLayer,
  remoteApiTunnelManagerLayer,
  type PairedNodeRuntimeAdapter,
  PairedNodeRuntimeAdapterLayer,
  type ResourceTunnelCarrier,
  ResourceTunnelCarrierLayer,
  type SealantRuntime,
  SealantRuntimeLayer,
  type BoatConfigError,
} from "@sealant/workspaces";
import {
  Config,
  Effect,
  type FileSystem,
  Layer,
  type Path,
  Redacted,
  Runtime,
  Schema,
} from "effect";
import {
  type Etag,
  type HttpPlatform,
  type HttpServer,
  type HttpServerError,
  HttpMiddleware,
  HttpRouter,
  HttpServerResponse,
} from "effect/http";
import type { SqlError } from "effect/sql/SqlError";

import * as ApiEnvLayer from "./config/layer.js";
import { revealed } from "./config/secrets.js";
import { ApiConfigError, ApiEnv } from "./config/service.js";
import { ControlPlaneHttpApiLayer } from "./routes/control-plane.http-api.js";
import { ControlPlaneEventsRoute } from "./routes/events/events.sse.js";
import * as AntigravityInferenceEngineLayer from "./routes/inference/antigravity-engine/layer.js";
import type { AntigravityInferenceEngine } from "./routes/inference/antigravity-engine/service.js";
import * as InferenceEngineLayer from "./routes/inference/claude-engine/layer.js";
import type { InferenceEngine } from "./routes/inference/claude-engine/service.js";
import * as CodexInferenceEngineLayer from "./routes/inference/codex-engine/layer.js";
import type { CodexInferenceEngine } from "./routes/inference/codex-engine/service.js";
import { NodeImagesRoute } from "./routes/nodes/nodes.images.js";
import { NodeInternalBridgeRoutes } from "./routes/nodes/nodes.internal.js";
import { NodeExchangeRoute } from "./routes/nodes/nodes.routes.js";
import { NodeConnectRoute } from "./routes/nodes/nodes.ws.js";
import { ResourceInstanceBackupRoute } from "./routes/resource-domains/resource-instances.backup.js";
import { ResourceInstanceExecRoute } from "./routes/resource-domains/resource-instances.exec.js";
import { SessionOutputStreamRoute } from "./routes/sessions/sessions.sse.js";
import { SessionAttachRoute } from "./routes/sessions/sessions.ws.js";
import { parseAllowedCaptureOrigins } from "./routes/workspaces/credential-destinations.js";
import { captureUpgradeHeads } from "./routes/workspaces/forward-upgrade.js";
import { WorkspaceForwardV2Route } from "./routes/workspaces/workspaces.forward-v2.js";
import { WorkspaceForwardRoute } from "./routes/workspaces/workspaces.ws.js";
import { BoatSettingsLayer } from "./services/boat-availability.js";
import * as BoatKeyClientsLayer from "./services/boat-key-clients/layer.js";
import type { BoatKeyClients } from "./services/boat-key-clients/service.js";
import { budgetLimitsOf } from "./services/budget-limits.js";
import { budgetsOff, makeRateWindow } from "./services/budgets.js";
import { CodexApiKeyConversionLayer } from "./services/codex-api-key-conversion.js";
import { ConnectedAccountDefaultsBackfillLayer } from "./services/connected-account-defaults-backfill.js";
import * as ControlPlaneCapabilitiesLayer from "./services/control-plane-capabilities/layer.js";
import type {
  BoatResourceLinkPublisherService,
  CredentialRefreshPublisherService,
  PackageStandardizerService,
  RegistryClientService,
  RunExecPublisherService,
  WorkspaceBuildJobPublisherService,
  WorkspaceLifecyclePublisherService,
} from "./services/control-plane-capabilities/service.js";
import * as ControlTargetOptionsLayer from "./services/control-target-options/layer.js";
import * as ExecutorAnswersLayer from "./services/executor-answers/layer.js";
import type { ExecutorAnswers } from "./services/executor-answers/service.js";
import * as ResourceRuntimeHostLayer from "./services/resource-runtime/layer.js";
import type { ResourceRuntimeHost } from "./services/resource-runtime/service.js";
import * as ServiceAuthLayer from "./services/service-auth/layer.js";
import { ServiceAuth } from "./services/service-auth/service.js";
import { servicePrincipalMiddleware } from "./services/service-principals.js";

/**
 * Parse `CORS_ALLOWED_ORIGINS` into a normalized set.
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
 * Database client layer (low-level):
 *
 * - `PgClient.layer(...)` builds the Postgres client/pool from runtime config.
 * - `SealantDBLayer.layer` builds our typed SQL DB service on top of that client.
 *
 * Lifecycle note:
 * This layer is allocated once at process startup and shared across requests.
 * It is not recreated per request.
 */
const pgClient = PgClient.layerConfig({
  url: Config.Redacted("DATABASE_URL"),
});
const databaseClientLayer = SealantDBLayer.layer.pipe(Layer.provide(pgClient));

/** The artifact store over the same Postgres client: one binding, for the telemetry read and write layers. */
const artifactStore = ArtifactStoreLayer.layer.pipe(Layer.provide(databaseClientLayer));

/**
 * pg-boss, in the same database: the API only publishes. It starts on the first publish and is
 * stopped with the server, so a shutdown no longer leaves its pool open.
 */
const jobQueueLayer = JobQueueLayer.layerConfig({
  databaseUrl: Config.Redacted("DATABASE_URL"),
});

/**
 * Control-plane events (`GET /v1/events`): one LISTEN for the whole process, holding one pooled
 * connection, shared by every stream. Built once with the server, never per request.
 */
const controlPlaneEventBusLayer = ControlPlaneEventBusLayer.layer.pipe(Layer.provide(pgClient));

/**
 * Repository layer (domain-level):
 *
 * `ControlPlaneDataAccessLayer` is a ready-made composition exported by `@sealant/db`.
 * It merges all repository services needed across control-plane route domains.
 *
 * This is the "sane default" composition point so app code stays minimal. The workspace egress
 * store (network policies, revocations, per-run proxies) is merged beside it.
 */
const databaseLayer = Layer.merge(ControlPlaneDataAccessLayer, WorkspaceEgressRepoLayer.layer).pipe(
  Layer.provide(databaseClientLayer),
);

/**
 * Source integration layer:
 *
 * This binds GitHub integration capabilities (API + app auth + webhook verification)
 * from the API's settings into an Effect service.
 */
const sourceIntegrationLayer = GitHubSourceIntegrationLayer.layer.pipe(
  Layer.provide(
    Layer.effect(
      GitHubSourceIntegrationConfig,
      Effect.map(ApiEnv, (env) => ({
        apiBaseUrl: env.GITHUB_API_BASE_URL,
        ...(env.GITHUB_APP_ID === undefined ? {} : { appId: env.GITHUB_APP_ID }),
        ...(env.GITHUB_APP_PRIVATE_KEY === undefined
          ? {}
          : { privateKey: env.GITHUB_APP_PRIVATE_KEY }),
        ...(env.GITHUB_APP_WEBHOOK_SECRET === undefined
          ? {}
          : { webhookSecret: env.GITHUB_APP_WEBHOOK_SECRET }),
      })),
    ),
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
const telemetryQueryLayer = TelemetryQueryLayer.layer.pipe(
  Layer.provide(Layer.mergeAll(databaseClientLayer, artifactStore)),
);

/**
 * Telemetry write layer:
 *
 * An exec run in its request records its processes into the telemetry log, as the worker does,
 * over the same Postgres client and artifact store as the read layer.
 */
const telemetrySinkLayer = TelemetrySinkLayer.layer.pipe(
  Layer.provide(Layer.mergeAll(databaseClientLayer, artifactStore)),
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
  Effect.map(ApiEnv, (env) =>
    env.SEALANT_CREDENTIALS_KEY === undefined
      ? CredentialCipherLayer.layerUnconfigured
      : CredentialCipherLayer.layerFromOptions({
          key: Redacted.value(env.SEALANT_CREDENTIALS_KEY).trim(),
        }),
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
const boatControlLayer = Layer.unwrap(
  Effect.gen(function* () {
    const env = yield* ApiEnv;
    if (env.SEALANT_CREDENTIALS_KEY === undefined) return Layer.empty;
    const boatProvider = yield* boatProviderFromEnv(env);
    return BoatRunControlLayer.layer.pipe(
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
  }),
);

/**
 * Warm daemon connections for the short control calls (session input, resize, signal, close, a
 * bind, a capture re-plan): a few per daemon, closed after a minute idle. Built once with the
 * request services, so every route group shares one pool per daemon.
 */
const daemonPoolLayer: Layer.Layer<DaemonConnections> = DaemonConnectionsLayer.layer.pipe(
  Layer.provide(SealantRuntimeLayer.layer),
);

/** One pairing service and one outbound WSS hub per process, shared with the paired-node adapter. */
const nodePairingServiceLayer = NodePairingServiceLayer.layer;
const nodeWssHubLayer = NodeWssHubLayer.layer.pipe(Layer.provide(controlPlaneEventBusLayer));
const nodeWssClientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(nodeWssHubLayer));

/** Paired-node runtime adapter backed by the process's single `NodeWssHub` and `NodePairingService`. */
const pairedNodeRuntimeAdapterLayer = PairedNodeRuntimeAdapterLayer.layer.pipe(
  Layer.provide(Layer.merge(nodeWssClientLayer, nodePairingServiceLayer)),
);

/**
 * Shared WireGuard-over-WSS resource tunnel carrier and paired-node tunnel manager.
 * When `SEALANT_WORKER_IMAGE_SOURCE_URL` + `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN` are set
 * (multi-process production deployment where the worker owns the Docker resource gateways), API
 * reads durable Postgres custody + live hub attachment directly and forwards rotate/close commands
 * to the authoritative worker over the internal bridge. In single-process dev/test mode, falls
 * back to the local Postgres-backed manager.
 */
const resourceTunnelCarrierLayer = ResourceTunnelCarrierLayer.layer;
const localPairedNodeResourceTunnelManagerLayer =
  PairedNodeResourceTunnelManagerLayer.layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(
        nodePairingServiceLayer,
        nodeWssClientLayer,
        resourceTunnelCarrierLayer,
        layerUnavailableGateway,
        credentialCipher,
        controlPlaneEventBusLayer,
      ),
    ),
  );
const pairedNodeResourceTunnelManagerLayer = Layer.unwrap(
  Effect.map(ApiEnv, (env) =>
    env.SEALANT_WORKER_IMAGE_SOURCE_URL !== undefined &&
    env.SEALANT_INTERNAL_NODE_BRIDGE_TOKEN !== undefined
      ? remoteApiTunnelManagerLayer({
          baseUrl: env.SEALANT_WORKER_IMAGE_SOURCE_URL,
          internalToken: env.SEALANT_INTERNAL_NODE_BRIDGE_TOKEN,
        }).pipe(Layer.provide(Layer.merge(nodePairingServiceLayer, nodeWssHubLayer)))
      : localPairedNodeResourceTunnelManagerLayer,
  ),
);

/**
 * OCI image source for `/v1/nodes/images/:digest/*`: streams from the worker's internal image
 * server when `SEALANT_WORKER_IMAGE_SOURCE_URL` + `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN` are set
 * (shipped self-host Compose where only the worker mounts `/var/run/docker.sock`), falling back to
 * local Docker for single-host/dev processes.
 */
const nodeImageSourceLayer: Layer.Layer<NodeImageSource, never, ApiEnv> = Layer.unwrap(
  Effect.map(ApiEnv, (env) =>
    env.SEALANT_WORKER_IMAGE_SOURCE_URL !== undefined &&
    env.SEALANT_INTERNAL_NODE_BRIDGE_TOKEN !== undefined
      ? NodeImageSourceRemote.layer({
          baseUrl: env.SEALANT_WORKER_IMAGE_SOURCE_URL,
          internalToken: env.SEALANT_INTERNAL_NODE_BRIDGE_TOKEN,
        })
      : NodeImageSourceLayer.layer,
  ),
);

/** The startup line the request services log when built; the root's build test counts it. */
export const REQUEST_SERVICES_READY = "[api] request services ready";

/** Every service the handlers and raw routes yield per request. */
export type RequestServices =
  | ApiEnv
  | ControlPlaneDataAccess
  | WorkspaceEgressRepo
  | ControlPlaneEventBus
  | GitHubSourceIntegrationService
  | PackageStandardizerService
  | RegistryClientService
  | WorkspaceBuildJobPublisherService
  | RunExecPublisherService
  | WorkspaceLifecyclePublisherService
  | BoatResourceLinkPublisherService
  | CredentialRefreshPublisherService
  | TelemetryQuery
  | TelemetrySink
  | CredentialCipher
  | SealantRuntime
  | DaemonConnections
  | InferenceEngine
  | CodexInferenceEngine
  | AntigravityInferenceEngine
  | ResourceRuntimeHost
  | ServiceAuth
  | BoatKeyClients
  | ExecutorAnswers
  | NodePairingService
  | NodeWssHub
  | NodeImageSource
  | PairedNodeRuntimeAdapter
  | ResourceTunnelCarrier
  | PairedNodeResourceTunnelManager;

/** What building the request services can fail with: a setting refused, or the database. */
export type RequestServicesError =
  | Config.ConfigError
  | SqlError
  | CredentialCipherError
  | ApiConfigError
  | BoatConfigError
  | BoatAccountStoreError;

/**
 * Every service the handlers and raw routes yield per request, built once per process. It needs
 * nothing from outside: its services, its infrastructure and its configuration are all here.
 */
export const RequestServicesLayer: Layer.Layer<RequestServices, RequestServicesError> =
  Layer.mergeAll(
    sourceIntegrationLayer,
    ControlPlaneCapabilitiesLayer.layer.pipe(Layer.provide(jobQueueLayer)),
    telemetryQueryLayer,
    telemetrySinkLayer,
    credentialCipher,
    boatControlLayer,
    // Daemon control-channel access. The short calls borrow from `daemonPoolLayer`; what
    // reads events or holds a stream (an exec's recording, an attach, a forward) connects itself.
    SealantRuntimeLayer.layer,
    daemonPoolLayer,
    // Built once per process with these services: its open exchanges and idle sweeper live in
    // this layer's scope and end when it closes.
    InferenceEngineLayer.layer,
    // The codex and antigravity engines are stateless (tool-less: every exchange settles in one
    // spawn).
    CodexInferenceEngineLayer.layer,
    AntigravityInferenceEngineLayer.layer,
    // Resource instances run on this process's Docker host (or refuse by the runtime's name).
    ResourceRuntimeHostLayer.layer.pipe(Layer.provide([databaseLayer, credentialCipher])),
    // Session creation waits on the recorder's `run.recording` event.
    controlPlaneEventBusLayer,
    // The install's Boat settings and how callers authenticate, from the API's settings.
    BoatSettingsLayer,
    BoatKeyClientsLayer.layer,
    // What executors said yes to, kept a while: one set per process.
    ExecutorAnswersLayer.layer,
    // How requests reach a daemon, with the process's one MicroVM endpoint-token store.
    ControlTargetOptionsLayer.layer,
    // Paired personal compute nodes (ADR 0030): pairing, outbound WSS hub, adapter, and image pull.
    nodePairingServiceLayer,
    nodeWssHubLayer,
    nodeImageSourceLayer,
    pairedNodeRuntimeAdapterLayer,
    resourceTunnelCarrierLayer,
    pairedNodeResourceTunnelManagerLayer,
    ServiceAuthLayer.layer,
    // Said once per build of these services: once per process.
    Layer.effectDiscard(Effect.logInfo(REQUEST_SERVICES_READY)),
    // Merged, not only provided: the handlers yield the repositories (see above) and the settings.
  ).pipe(Layer.provideMerge(databaseLayer), Layer.provideMerge(ApiEnvLayer.layer));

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
const corsMiddleware = (corsAllowedOrigins: string) => {
  // Two modes: wildcard `*` allows everything; an explicit list allows only configured origins.
  const allowAllOrigins = corsAllowedOrigins.trim() === "*";
  const allowedOrigins = parseAllowedOrigins(corsAllowedOrigins);
  return HttpMiddleware.cors({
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
};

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

/** Paired compute node pairing exchange, image pull proxy, internal bridge, and WSS connect routes (ADR 0030). */
const nodesLayer = Layer.mergeAll(
  NodeConnectRoute,
  NodeExchangeRoute,
  NodeImagesRoute,
  NodeInternalBridgeRoutes,
);

/**
 * Every route group that reaches the request services, given them by ONE `provideRequest`: its
 * middleware builds `RequestServicesLayer` once, so the contract handlers, the SSE and WebSocket
 * routes, the forwards and the resource exec share one instance of every repository, client, bus,
 * Boat control runtime and resource runtime host. (Five calls built five copies of everything not
 * already in the root memo map.) `RequestServicesLayer` is also provided at the root below, which
 * builds its services in the root memo map, before the routes, beside the startup layers that
 * share its pool. On effect 4.0.5 the `mergeAll` and `provide` combinators that compose it are not
 * memoized, so `provideRequest` composes it again, in a fork of the root memo map; every service
 * layer under it (`Layer.effect`, which is memoized) is found there already built, so the routes
 * get the root's instances, not new ones.
 */
const requestRoutesLayer = Layer.mergeAll(
  apiLayer,
  sseLayer,
  wsLayer,
  forwardLayer,
  resourceExecLayer,
  nodesLayer,
).pipe(HttpRouter.provideRequest(RequestServicesLayer));

const appLayer = Layer.mergeAll(requestRoutesLayer, eventsLayer, docsLayer);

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
 * outside the development exception, `resolveAuthPosture`). Read from the API's settings, so a
 * test gives its own `ConfigProvider`.
 */
export const StartupChecksLayer: Layer.Layer<never, ApiStartupError | ApiConfigError> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const env = yield* ApiEnv;
      if (parseAllowedCaptureOrigins(env.SEALANT_CAPTURE_ALLOWED_ENDPOINTS) === null) {
        return yield* new ApiStartupError({
          message:
            "SEALANT_CAPTURE_ALLOWED_ENDPOINTS must be comma-separated http(s) origins with no path.",
        });
      }
      const { posture } = yield* ServiceAuth;
      if (posture.kind === "refused")
        return yield* new ApiStartupError({ message: posture.message });
    }),
  ).pipe(Layer.provide(ServiceAuthLayer.layer), Layer.provide(ApiEnvLayer.layer));

/**
 * The authentication gate (services/service-principals.ts), inside CORS so preflights and the 401
 * itself carry CORS headers. Without service keys the process has already refused to start,
 * unless the development exception made it open (`resolveAuthPosture`).
 */
const serverMiddleware = Effect.gen(function* () {
  const env = yield* ApiEnv;
  const { principals } = yield* ServiceAuth;
  const limits = budgetLimitsOf(env);
  const authGate = servicePrincipalMiddleware(
    principals,
    revealed(env.WORKSPACE_SSH_GATEWAY_TOKEN)?.trim(),
    {
      window: makeRateWindow(),
      requestsPerMinute: limits.principalRequestsPerMinute,
      ownerRequestsPerMinute: limits.serviceOwnerRequestsPerMinute,
      unownedRequestsPerMinute: limits.serviceUnownedRequestsPerMinute,
      interactiveReservePercent: env.SEALANT_BUDGET_REQUEST_INTERACTIVE_RESERVE_PERCENT,
    },
    revealed(env.SEALANT_INTERNAL_NODE_BRIDGE_TOKEN)?.trim(),
  );
  const cors = corsMiddleware(env.CORS_ALLOWED_ORIGINS);
  return HttpMiddleware.make((app) => cors(authGate(app)));
});

/**
 * Where this process's spans, logs and errors go: off unless `SENTRY_DSN` is set
 * (@sealant/observability).
 */
const observabilitySetting = observabilitySettingConfig({
  serviceName: "sealant-api",
  buildRelease: bundledRelease(),
});

/** Startup diagnostics for operational visibility, logged once the server layer is built. */
const startupLogLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const env = yield* ApiEnv;
    const databaseUrl = new URL(Redacted.value(env.DATABASE_URL));
    yield* Effect.logInfo(
      `[api] database: ${databaseUrl.protocol}//${databaseUrl.host}${databaseUrl.pathname}`,
    );
    yield* Effect.logInfo(`[api] ${describeSetting(yield* observabilitySetting)}`);
    yield* Effect.logInfo(`[api] repology endpoint: ${urlForDisplay(env.REPOLOGY_API_BASE_URL)}`);
    const { posture } = yield* ServiceAuth;
    yield* Effect.logInfo(
      posture.kind === "closed"
        ? "[api] authentication: service keys required on /v1"
        : "[api] authentication: OPEN (SEALANT_ALLOW_OPEN_API, development only) — every /v1 route is served without a credential; keep this API on loopback",
    );
    const budgetsTurnedOff = budgetsOff(budgetLimitsOf(env));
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
).pipe(Layer.provide(ServiceAuthLayer.layer), Layer.provide(ApiEnvLayer.layer));

// What the server observes (request spans, logs, error reports) holds credentials: the browser
// routes take their bearer as `?token=`, headers carry others, HTTP errors quote and hold their
// request. Observers receive plain, redacted data only (the credential redaction in
// @sealant/observability), and the exporters sit beneath that redaction. It is provided last, so
// the startup layers (which read sealed credentials) are beneath it.
/** Why the API did not start; each is reported once and exits the process non-zero. */
export type ServerStartupError =
  | ApiConfigError
  | ApiStartupError
  | BoatAccountStoreError
  | BoatConfigError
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
export const ServedAppLayer: Layer.Layer<
  never,
  RequestServicesError,
  | HttpServer.HttpServer
  | HttpPlatform.HttpPlatform
  | Etag.Generator
  | FileSystem.FileSystem
  | Path.Path
> = Layer.unwrap(
  Effect.map(serverMiddleware, (middleware) =>
    HttpRouter.serve(appLayer, { middleware: (app) => middleware(app) }),
  ),
).pipe(
  Layer.provide(RequestServicesLayer),
  Layer.provide(ServiceAuthLayer.layer),
  Layer.provide(ApiEnvLayer.layer),
);

const httpServerLayer = Layer.unwrap(
  Effect.map(Config.Port("PORT").pipe(Config.withDefault(4000)), (port) =>
    NodeHttpServer.layer(() => withSentryTraceFallback(captureUpgradeHeads(createServer())), {
      port,
    }),
  ),
);

/** What the served routes run over: the HTTP listener and the platform services it brings. */
export type ApiListener =
  | HttpServer.HttpServer
  | HttpPlatform.HttpPlatform
  | Etag.Generator
  | FileSystem.FileSystem
  | Path.Path;

/**
 * The whole API over `listener`, in production order: observability first, then the startup
 * checks and log, the probes, the startup jobs, and last the served routes over the listener, which
 * starts listening only once everything beneath it has built. `ServerLayer` is this over the real
 * listener; the root's build test gives it a test one.
 */
export const serverOver = <E>(
  listener: Layer.Layer<ApiListener, E>,
): Layer.Layer<never, ServerStartupError | E> =>
  ServedAppLayer.pipe(
    Layer.provide(listener),
    Layer.provide(ConnectedAccountDefaultsBackfillLayer.pipe(Layer.provide(databaseLayer))),
    Layer.provide(
      CodexApiKeyConversionLayer.pipe(
        Layer.provide(
          Layer.mergeAll(databaseLayer, credentialCipher).pipe(
            Layer.provideMerge(ApiEnvLayer.layer),
          ),
        ),
      ),
    ),
    // Health and readiness polls start no trace of their own (one would land in Sentry per poll).
    Layer.provide(UntracedProbesLayer),
    Layer.provide(startupLogLayer),
    Layer.provide(StartupChecksLayer),
    Layer.provide(Layer.unwrap(Effect.map(observabilitySetting, ProcessObservedLayer))),
  );

export const ServerLayer: Layer.Layer<never, ServerStartupError> = serverOver(httpServerLayer);
