/**
 * The worker's composition root: the one place that names its infrastructure (one Postgres pool,
 * the job queue, the observers) and the one layer `index.ts` launches.
 *
 * Shutdown is the layers' release order, which follows their dependencies: what depends on a
 * layer is released before it.
 *
 * 1. The workers: every job consumer stops fetching at once and waits for its delivery in hand,
 *    every sweep (Boat's included) is interrupted, and the telemetry recorder releases its leases.
 * 2. The workspace assembly: the stops it started for failed Boat launches are interrupted.
 * 3. Boat: the maps of every account's Boat owners and image catalogs, then the tunnel carrier,
 *    now that nothing in flight uses them; then the resource host it runs gateways on.
 * 4. The repositories, then the pool and the job queue (pg-boss stops gracefully).
 * 5. The observers flush what is left (bounded), last, so every step above is exported.
 */
import * as PgClient from "@effect/sql-pg/PgClient";
import type { CredentialCipherError } from "@sealant/credentials";
import { ControlPlaneEventBusLayer, SealantDBLayer } from "@sealant/db";
import { JobQueueLayer, type JobQueueConsumerStartError } from "@sealant/jobs";
import {
  bundledRelease,
  describeSetting,
  ProcessObservedLayer,
  observabilitySettingConfig,
} from "@sealant/observability";
import { urlForDisplay } from "@sealant/validators/url-for-display";
import { Config, Effect, Layer, Redacted } from "effect";
import type { HttpServerError } from "effect/http";
import type { SqlError } from "effect/sql/SqlError";

import * as DataAccess from "./data-access.js";
import * as SettingsLayer from "./settings/layer.js";
import { WorkerConfigError, WorkerSettings } from "./settings/service.js";
import * as Boat from "./workers/boat-assembly.js";
import type { BoatAssemblyError } from "./workers/boat/shared.js";
import * as NodeImagesServer from "./workers/node-images/layer.js";
import * as Telemetry from "./workers/telemetry.js";
import * as Workspaces from "./workers/workspaces.js";
import type { WorkspaceAssemblyError } from "./workers/workspaces/shared.js";

const DatabaseUrl = Config.Redacted("DATABASE_URL");

/** The process's one Postgres pool. Only the telemetry layer's event bus reaches it directly. */
const PgLayer = PgClient.layerConfig({ url: DatabaseUrl });

/** The drizzle client over the one pool. */
const SqlLayer = SealantDBLayer.layer.pipe(Layer.provide(PgLayer));

/**
 * pg-boss, in the same database: started on first use, so the consumers start it, and a database
 * that is not up yet is waited for. Stopped when the worker shuts down.
 */
const QueueLayer = JobQueueLayer.layerConfig({ databaseUrl: DatabaseUrl });

/** Single shared Postgres LISTEN event bus for telemetry ingest and paired-node tunnel sync. */
const EventBusLayer = ControlPlaneEventBusLayer.layer.pipe(Layer.provide(PgLayer));

const Infrastructure = Layer.mergeAll(
  SqlLayer,
  EventBusLayer,
  QueueLayer,
  SettingsLayer.layer,
  SettingsLayer.layerCipher,
);

/**
 * The observers (traces, logs and errors to Sentry when SENTRY_DSN is set; the credential
 * redaction always), provided to every fiber of this graph. Released last.
 */
const ObservabilityLayer: Layer.Layer<never, Config.ConfigError> = Layer.unwrap(
  Effect.gen(function* () {
    const setting = yield* observabilitySettingConfig({
      serviceName: "sealant-worker",
      buildRelease: bundledRelease(),
    });
    return Layer.merge(
      ProcessObservedLayer(setting),
      Layer.effectDiscard(Effect.logInfo(`Sealant worker ${describeSetting(setting)}`)),
    );
  }),
);

/** Says, once the settings are read, what this worker runs against. */
const StartupLog = Layer.effectDiscard(
  Effect.gen(function* () {
    const env = yield* WorkerSettings;
    const databaseUrl = new URL(Redacted.value(yield* DatabaseUrl));
    yield* Effect.logInfo("Sealant worker starting").pipe(
      Effect.annotateLogs({
        workerId: env.WORKER_ID,
        imageStore:
          env.REGISTRY_BASE_URL === undefined
            ? "docker-engine"
            : urlForDisplay(env.REGISTRY_BASE_URL),
        database: `${databaseUrl.protocol}//${databaseUrl.host}${databaseUrl.pathname}`,
        defaultRuntimeAdapter: env.DEFAULT_RUNTIME_ADAPTER,
        defaultSshBindHost: env.DEFAULT_SSH_BIND_HOST,
      }),
    );
  }),
);

/** What `R` still requires once a layer providing `ROut`, itself requiring `RIn`, is provided. */
type ProvidedBy<R, ROut, RIn> = RIn | Exclude<R, ROut>;

/**
 * The root's shape, for its build test: each tier provided to everything above it, so each is
 * released only after everything that depends on it. Production calls it once, below.
 */
export const composeWorker = <EW, RW, A, EA, RA, B, EB, RB, D, ED, RD, I, EI, RI, EO>(parts: {
  readonly workers: Layer.Layer<never, EW, RW>;
  readonly assembly: Layer.Layer<A, EA, RA>;
  readonly boat: Layer.Layer<B, EB, RB>;
  readonly dataAccess: Layer.Layer<D, ED, RD>;
  readonly infrastructure: Layer.Layer<I, EI, RI>;
  readonly observability: Layer.Layer<never, EO>;
}): Layer.Layer<
  never,
  EW | EA | EB | ED | EI | EO,
  ProvidedBy<ProvidedBy<ProvidedBy<ProvidedBy<RW, A, RA>, B, RB>, D, RD>, I, RI>
> =>
  parts.workers.pipe(
    Layer.provide(parts.assembly),
    Layer.provide(parts.boat),
    Layer.provide(parts.dataAccess),
    Layer.provide(parts.infrastructure),
    Layer.provide(parts.observability),
  );

/** Why the worker did not start; each is reported once and exits the process non-zero. */
export type WorkerStartupError =
  | Config.ConfigError
  | SqlError
  | CredentialCipherError
  | JobQueueConsumerStartError
  | HttpServerError.ServeError
  | WorkerConfigError
  | BoatAssemblyError
  | WorkspaceAssemblyError;

export const WorkerMainLayer: Layer.Layer<never, WorkerStartupError> = composeWorker({
  workers: Layer.mergeAll(
    StartupLog,
    NodeImagesServer.layer,
    Workspaces.ConsumersLayer,
    Workspaces.SweepsLayer,
    Telemetry.layer,
  ),
  assembly: Workspaces.layer,
  boat: Boat.layer,
  dataAccess: DataAccess.layer,
  infrastructure: Infrastructure,
  observability: ObservabilityLayer,
});
