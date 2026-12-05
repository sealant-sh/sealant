import { type TelemetryEvent } from "@sealant/db";
import { Context, Effect, Stream } from "effect";

import { type TelemetrySinkError } from "../errors.js";
import type { LossSpanInput, NormalizedEvent } from "../types.js";

export interface OpenEpochInput {
  readonly runId: string;
  readonly runtimeId: string;
  readonly schemaVersion: number;
}

export interface OpenEpochResult {
  readonly epochId: string;
  readonly resumeFromSequence: bigint | null;
}

export interface AppendBatchInput {
  readonly runId: string;
  readonly runtimeId: string;
  readonly batch: readonly NormalizedEvent[];
}

export interface InsertLossSpanInput {
  readonly runId: string;
  readonly runtimeId: string;
  readonly span: LossSpanInput;
}

export interface CloseEpochInput {
  readonly runId: string;
  readonly runtimeId: string;
  readonly closeReason: "stream-end" | "transport-close" | "shutdown";
  /** When true (no clean terminal STOPPED), record an `early_close` loss span. */
  readonly suspicious: boolean;
}

export interface TelemetrySinkService {
  readonly openEpoch: (input: OpenEpochInput) => Effect.Effect<OpenEpochResult, TelemetrySinkError>;
  /**
   * Append a batch idempotently; returns ONLY the newly-committed events. Fails with a
   * `TelemetrySinkConflictError` when an event is not the one the log holds at its id or position.
   */
  readonly appendBatch: (
    input: AppendBatchInput,
  ) => Effect.Effect<readonly NormalizedEvent[], TelemetrySinkError>;
  readonly insertLossSpan: (input: InsertLossSpanInput) => Effect.Effect<void, TelemetrySinkError>;
  readonly closeEpoch: (input: CloseEpochInput) => Effect.Effect<void, TelemetrySinkError>;
  readonly getMaxSequence: (runtimeId: string) => Effect.Effect<bigint | null, TelemetrySinkError>;
  readonly streamRawLog: (runId: string) => Stream.Stream<TelemetryEvent, TelemetrySinkError>;
}

export class TelemetrySink extends Context.Service<TelemetrySink, TelemetrySinkService>()(
  "@sealant/telemetry/sink/TelemetrySink",
) {}
