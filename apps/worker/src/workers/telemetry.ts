/**
 * Telemetry worker-kind: records every running interactive run's telemetry
 * (`telemetry-ingest.ts`), leased so that of several workers one records each run, and started by
 * the control-plane events (`run.status`) rather than a poll; and settles the interactive runs
 * that ended (`settle-interactive-runs.ts`).
 *
 * It runs on the worker root's one Postgres pool (the repositories, the leases and the events
 * LISTEN), and reaches runs the way the workspace worker does: Docker, Kubernetes, Cloudflare, or
 * Boat through the hosted control relay the assembly holds. Without that relay a Boat session would
 * never record (VM 131 run 6).
 */
import type * as PgClient from "@effect/sql-pg/PgClient";
import {
  ControlPlaneEventBusLayer,
  type DatabaseTransaction,
  type RunRepo,
  type SealantDB,
  TelemetryIngestLeasesLayer,
  type WorkspaceRepo,
  type WorkspaceRuntimeInstanceRepo,
  type WorkspaceSessionRepo,
} from "@sealant/db";
import {
  ExecutionRunResolverLayer,
  ArtifactStoreLayer,
  TelemetrySinkLayer,
  TelemetryIngesterLayer,
  TelemetryQueryLayer,
} from "@sealant/telemetry";
import { SealantRuntimeLayer } from "@sealant/workspaces";
import { type Config, Effect, Layer } from "effect";

import {
  SETTLE_INTERACTIVE_RUNS_EVERY,
  settleInteractiveRunsEffect,
} from "./settle-interactive-runs.js";
import { sweep } from "./sweep.js";
import * as TelemetryIngest from "./telemetry-ingest/layer.js";
import { WorkspaceTargets } from "./workspaces/targets/service.js";

const IngesterLayer = TelemetryIngesterLayer.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      SealantRuntimeLayer.layer,
      TelemetrySinkLayer.layer.pipe(Layer.provide(ArtifactStoreLayer.layer)),
      ExecutionRunResolverLayer.layer,
    ),
  ),
);

/**
 * Interactive runs settled in the background (`settle-interactive-runs.ts`): a run whose session
 * ended or whose workspace stopped settles without waiting for a client to read it.
 */
const SettleInteractiveRuns = Layer.effectDiscard(
  sweep(
    "interactive_run_settlement",
    { every: SETTLE_INTERACTIVE_RUNS_EVERY },
    settleInteractiveRunsEffect.pipe(
      Effect.tap((report) =>
        report.settled + report.failed > 0
          ? Effect.logInfo("Interactive runs settled").pipe(Effect.annotateLogs({ ...report }))
          : Effect.void,
      ),
    ),
  ),
).pipe(Layer.provide(TelemetryQueryLayer.layer.pipe(Layer.provide(ArtifactStoreLayer.layer))));

export const layer: Layer.Layer<
  never,
  Config.ConfigError,
  | SealantDB
  | PgClient.PgClient
  | WorkspaceTargets
  | RunRepo
  | WorkspaceRepo
  | WorkspaceRuntimeInstanceRepo
  | WorkspaceSessionRepo
  | DatabaseTransaction
> = Layer.mergeAll(
  TelemetryIngest.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IngesterLayer,
        TelemetryIngest.layerRunTargets,
        TelemetryIngestLeasesLayer.layer,
        ControlPlaneEventBusLayer.layer,
      ),
    ),
  ),
  SettleInteractiveRuns,
);
