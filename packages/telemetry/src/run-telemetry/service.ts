import { Context, Effect, Stream } from "effect";

import { type TelemetryQueryError } from "../errors.js";
import { type TelemetryQueryService } from "../query/service.js";
import type { FileTreeSnapshot, NetConn, ProcessTree, RunRollup, TimelineEntry } from "../types.js";

export interface RunTelemetryService {
  // ---- MVP (implemented) ----
  readonly listRuns: TelemetryQueryService["listRuns"];
  readonly getTimeline: TelemetryQueryService["getTimeline"];
  readonly getEvent: TelemetryQueryService["getEvent"];
  readonly getLossReport: TelemetryQueryService["getLossReport"];
  readonly reconstructScrollback: TelemetryQueryService["reconstructScrollback"];
  readonly scrollbackChunks: TelemetryQueryService["scrollbackChunks"];
  readonly maxSequence: TelemetryQueryService["maxSequence"];
  readonly hasEpoch: TelemetryQueryService["hasEpoch"];

  // ---- FUTURE (typed; fail with TelemetryQueryUnimplementedError) ----
  readonly getRunRollup: (runId: string) => Effect.Effect<RunRollup, TelemetryQueryError>;
  readonly reconstructFileTree: (
    runId: string,
    atSequence: bigint,
  ) => Effect.Effect<FileTreeSnapshot, TelemetryQueryError>;
  readonly reconstructProcessTree: (
    runId: string,
    atSequence: bigint,
  ) => Effect.Effect<ProcessTree, TelemetryQueryError>;
  readonly reconstructNetworkInFlight: (
    runId: string,
    atSequence: bigint,
  ) => Effect.Effect<readonly NetConn[], TelemetryQueryError>;
  readonly tail: (
    runId: string,
    fromSequence?: bigint,
  ) => Stream.Stream<TimelineEntry, TelemetryQueryError>;
}

export class RunTelemetry extends Context.Service<RunTelemetry, RunTelemetryService>()(
  "@sealant/telemetry/run-telemetry/RunTelemetry",
) {}
