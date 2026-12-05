import { type SealantTarget } from "@sealant/workspaces";
import { Context, Effect } from "effect";
import type * as Scope from "effect/Scope";

import { type TelemetryIngesterError } from "../errors.js";

export interface TelemetryIngesterService {
  /** Ingest the full telemetry stream for `runId` from `target` until the connection ends. */
  readonly run: (
    runId: string,
    target: SealantTarget,
  ) => Effect.Effect<void, TelemetryIngesterError, Scope.Scope>;
}

export class TelemetryIngester extends Context.Service<
  TelemetryIngester,
  TelemetryIngesterService
>()("@sealant/telemetry/ingester/TelemetryIngester") {}
