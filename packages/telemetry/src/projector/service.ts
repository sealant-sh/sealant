import { Context, Effect } from "effect";

import { type TelemetryProjectorError } from "../errors.js";

export interface TelemetryProjectorService {
  /** Truncate this run's projections and re-fold them from the log. */
  readonly rebuild: (runId: string) => Effect.Effect<void, TelemetryProjectorError>;
}

export class TelemetryProjector extends Context.Service<
  TelemetryProjector,
  TelemetryProjectorService
>()("@sealant/telemetry/projector/TelemetryProjector") {}
