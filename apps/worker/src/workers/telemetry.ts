/**
 * Telemetry worker-kind: records every running interactive run's telemetry
 * (`telemetry-ingest.ts`), leased so that of several workers one records each run, and started by
 * the control-plane events (`run.status`) rather than a poll.
 *
 * This is the worker's composition root for it: one Postgres pool, shared by the repositories, the
 * leases and the events LISTEN, and the runtime this worker reaches runs through (Docker,
 * Kubernetes, Cloudflare, or Boat through the hosted control relay the workspace worker hands it).
 */
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  ControlPlaneEventBusLayer,
  RunRepoLive,
  SealantDBLive,
  TelemetryIngestLeasesLayer,
  WorkspaceRepoLive,
  WorkspaceRuntimeInstanceRepoLive,
} from "@sealant/db";
import {
  ExecutionRunResolverLive,
  InlineByteaArtifactStoreLive,
  PostgresTelemetrySinkLive,
  TelemetryIngesterLive,
} from "@sealant/telemetry";
import type { WorkerEnv } from "@sealant/validators/env";
import {
  SealantRuntimeControlLive,
  targetDerivationOptionsFromEnv,
  type SealantTargetDerivationOptions,
} from "@sealant/workspaces";
import { Layer, ManagedRuntime, Redacted } from "effect";
import type { SqlError } from "effect/sql/SqlError";

import * as TelemetryIngest from "./telemetry-ingest.js";

/** What this worker cannot derive from its environment: the workspace worker's Boat control. */
export interface TelemetryWorkerOptions {
  readonly boatConnectMaterial?: SealantTargetDerivationOptions["boatConnectMaterial"];
}

/**
 * Starts the telemetry worker and returns its shutdown handle, in `startWorkspaceWorker`'s shape so
 * `startWorkers` can compose it. Resolves once the worker runs; `stop` interrupts every ingester,
 * releasing its lease, before the pool closes.
 */
export const startTelemetryWorker = async (
  env: WorkerEnv,
  options: TelemetryWorkerOptions = {},
) => {
  const targetOptions: SealantTargetDerivationOptions = {
    ...targetDerivationOptionsFromEnv(env),
    ...(options.boatConnectMaterial === undefined
      ? {}
      : { boatConnectMaterial: options.boatConnectMaterial }),
  };
  const PgLayer = PgClient.layer({ url: Redacted.make(env.DATABASE_URL) });
  const DbLayer = SealantDBLive.pipe(Layer.provide(PgLayer));
  const ReposLayer = Layer.mergeAll(
    RunRepoLive,
    WorkspaceRepoLive,
    WorkspaceRuntimeInstanceRepoLive,
    TelemetryIngestLeasesLayer.layer,
  ).pipe(Layer.provide(DbLayer));
  const ArtifactsLayer = InlineByteaArtifactStoreLive.pipe(Layer.provide(DbLayer));
  const IngesterLayer = TelemetryIngesterLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        SealantRuntimeControlLive,
        PostgresTelemetrySinkLive.pipe(Layer.provide(Layer.mergeAll(DbLayer, ArtifactsLayer))),
        ExecutionRunResolverLive.pipe(Layer.provide(DbLayer)),
      ),
    ),
  );
  const TelemetryWorkerLayer: Layer.Layer<never, SqlError> = TelemetryIngest.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IngesterLayer,
        ReposLayer,
        TelemetryIngest.layerRunTargets(targetOptions).pipe(Layer.provide(ReposLayer)),
        ControlPlaneEventBusLayer.layer.pipe(Layer.provide(PgLayer)),
      ),
    ),
  );

  const runtime = ManagedRuntime.make(TelemetryWorkerLayer);
  // Builds the layer, which starts the worker, and fails the start if it cannot.
  await runtime.context();
  return { stop: () => runtime.dispose() };
};
