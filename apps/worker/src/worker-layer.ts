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
 * 3. Boat: every account's Boat owners, then the tunnel carrier, now that nothing in flight uses
 *    them (bounded); then the resource host it runs gateways on.
 * 4. The repositories, then the pool and the job queue (pg-boss stops gracefully).
 * 5. The observers flush what is left (bounded), last, so every step above is exported.
 */
import * as PgClient from "@effect/sql-pg/PgClient";
import type { CredentialCipherError } from "@sealant/credentials";
import { SealantDBLive } from "@sealant/db";
import {
  jobQueueLayerConfig,
  type JobQueueConsumerStartError,
  type JobQueueStartError,
} from "@sealant/jobs";
import {
  bundledRelease,
  describeSetting,
  installProcessObservability,
  observabilitySettingFromEnv,
} from "@sealant/observability";
import { urlForDisplay } from "@sealant/validators/url-for-display";
import { Config, Effect, Layer, Redacted } from "effect";
import type { SqlError } from "effect/sql/SqlError";

import * as DataAccess from "./data-access.js";
import * as Settings from "./settings.js";
import * as Boat from "./workers/boat-assembly.js";
import * as ResourceHost from "./workers/resource-host.js";
import * as Telemetry from "./workers/telemetry.js";
import * as Workspaces from "./workers/workspaces.js";

const DatabaseUrl = Config.Redacted("DATABASE_URL");

/** The process's one Postgres pool, and the drizzle client over it. */
const SqlLayer = SealantDBLive.pipe(Layer.provideMerge(PgClient.layerConfig({ url: DatabaseUrl })));

/** pg-boss, in the same database; a database that is not up yet is waited for. */
const JobQueueLayer = jobQueueLayerConfig({ databaseUrl: DatabaseUrl });

const Infrastructure = Layer.mergeAll(
  SqlLayer,
  JobQueueLayer,
  Settings.layer,
  Settings.layerCipher,
);

/**
 * The observers (traces, logs and errors to Sentry when SENTRY_DSN is set; the credential
 * redaction always), installed for the Promise-hosted libraries' roots too, and provided to every
 * fiber of this graph. Released last.
 */
const ObservabilityLayer: Layer.Layer<never> = Layer.unwrap(
  Effect.gen(function* () {
    const setting = observabilitySettingFromEnv(process.env, {
      serviceName: "sealant-worker",
      buildRelease: bundledRelease(),
    });
    const observability = yield* Effect.acquireRelease(
      Effect.promise(() => installProcessObservability(setting)),
      (installed) => Effect.promise(() => installed.shutdown()),
    );
    return Layer.succeedContext(observability.context).pipe(
      Layer.merge(
        Layer.effectDiscard(
          Effect.logInfo(`Sealant worker ${describeSetting(observability.setting)}`),
        ),
      ),
    );
  }),
);

/** Says, once the settings are read, what this worker runs against. */
const StartupLog = Layer.effectDiscard(
  Effect.gen(function* () {
    const env = yield* Settings.WorkerSettings;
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
}) =>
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
  | JobQueueStartError
  | JobQueueConsumerStartError
  | Settings.WorkerConfigError
  | Boat.BoatAssemblyError
  | Workspaces.WorkspaceAssemblyError;

export const WorkerMainLayer: Layer.Layer<never, WorkerStartupError> = composeWorker({
  workers: Layer.mergeAll(
    StartupLog,
    Workspaces.ConsumersLayer,
    Workspaces.SweepsLayer,
    Telemetry.layer,
  ),
  assembly: Workspaces.layer,
  // Boat runs its resource gateway on the worker's resource host, which the assembly uses too.
  boat: Boat.layer.pipe(Layer.provideMerge(ResourceHost.layer)),
  dataAccess: DataAccess.layer,
  infrastructure: Infrastructure,
  observability: ObservabilityLayer,
});
