/**
 * Telemetry worker-kind: records every running interactive run's telemetry
 * (`telemetry-ingest.ts`), leased so that of several workers one records each run, and started by
 * the control-plane events (`run.status`) rather than a poll.
 *
 * It runs on the worker root's one Postgres pool (the repositories, the leases and the events
 * LISTEN), and reaches runs the way the workspace worker does: Docker, Kubernetes, Cloudflare, or
 * Boat through the hosted control relay the assembly holds. Without that relay a Boat session would
 * never record (VM 131 run 6).
 */
import type * as PgClient from "@effect/sql-pg/PgClient";
import {
  ControlPlaneEventBusLayer,
  type RunRepo,
  type SealantDB,
  TelemetryIngestLeasesLayer,
  type WorkspaceRepo,
  type WorkspaceRuntimeInstanceRepo,
} from "@sealant/db";
import {
  ExecutionRunResolverLive,
  InlineByteaArtifactStoreLive,
  PostgresTelemetrySinkLive,
  TelemetryIngesterLive,
} from "@sealant/telemetry";
import { SealantRuntimeControlLive } from "@sealant/workspaces";
import { Effect, Layer } from "effect";

import * as TelemetryIngest from "./telemetry-ingest.js";
import { WorkspaceAssembly } from "./workspaces.js";

const IngesterLayer = TelemetryIngesterLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      SealantRuntimeControlLive,
      PostgresTelemetrySinkLive.pipe(Layer.provide(InlineByteaArtifactStoreLive)),
      ExecutionRunResolverLive,
    ),
  ),
);

/** Run targets reached with the assembly's exec target options (Boat's control relay included). */
const RunTargetsLayer = Layer.unwrap(
  Effect.map(WorkspaceAssembly, (assembly) =>
    TelemetryIngest.layerRunTargets(assembly.targetOptions),
  ),
);

export const layer: Layer.Layer<
  never,
  never,
  | SealantDB
  | PgClient.PgClient
  | WorkspaceAssembly
  | RunRepo
  | WorkspaceRepo
  | WorkspaceRuntimeInstanceRepo
> = TelemetryIngest.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      IngesterLayer,
      RunTargetsLayer,
      TelemetryIngestLeasesLayer.layer,
      ControlPlaneEventBusLayer.layer,
    ),
  ),
);
