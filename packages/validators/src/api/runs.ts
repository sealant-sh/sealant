import { Schema } from "effect";

import { TrimmedNonEmpty } from "../schema.js";

/**
 * Run + execution-record schemas — the web app's view of the sealant API run wire contract
 * (packages/api-contracts/src/core-api/runs.ts). uint64 sequences and timestamps stay decimal
 * strings end-to-end; the UI converts to bigint only where it must compare or sort.
 */

export const runStatusValues = ["queued", "running", "completed", "failed", "cancelled"] as const;
export const runStatusSchema = Schema.Literals(runStatusValues);

export const runModeSchema = Schema.Literals(["one-shot", "interactive"]);

export const runIdParamsSchema = Schema.Struct({
  runId: TrimmedNonEmpty,
});

export const runSchema = Schema.Struct({
  runId: Schema.String,
  workspaceId: Schema.String,
  attemptId: Schema.optional(Schema.String),
  ownerUserId: Schema.String,
  harnessId: Schema.String,
  mode: runModeSchema,
  status: runStatusSchema,
  prompt: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Finite),
  exitSignal: Schema.optional(Schema.Finite),
  errorMessage: Schema.optional(Schema.String),
  startedAt: Schema.optional(Schema.String),
  finishedAt: Schema.optional(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type Run = typeof runSchema.Type;

export const listRunsQuerySchema = Schema.Struct({
  workspaceId: Schema.optional(TrimmedNonEmpty),
  status: Schema.optional(runStatusSchema),
  limit: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200)),
  ),
});

export const listRunsResponseSchema = Schema.Struct({
  items: Schema.Array(runSchema),
});

// ---------------------------------------------------------------------------------------------
// Execution record — timeline
// ---------------------------------------------------------------------------------------------

/** The 12 EventEnvelope payload cases plus `unknown` (mirrors @sealant/telemetry payloadCaseValues). */
export const runTimelineKindValues = [
  "runtimeStateChanged",
  "runtimeHeartbeat",
  "processStarted",
  "processExited",
  "ioChunk",
  "telemetryDropped",
  "fileChange",
  "fileWatchOverflow",
  "fileSnapshotCompleted",
  "fileDiffAvailable",
  "networkRequest",
  "networkSourceObserved",
  "unknown",
] as const;
export const runTimelineKindSchema = Schema.Literals(runTimelineKindValues);
export type RunTimelineKind = typeof runTimelineKindSchema.Type;

export const runTimelineEntrySchema = Schema.Struct({
  eventId: Schema.String,
  sequence: Schema.String, // decimal-string uint64
  kind: Schema.String,
  occurredAt: Schema.String, // decimal-string monotonic timestamp
  summary: Schema.String,
  ref: Schema.optional(Schema.Unknown),
  processId: Schema.optional(Schema.String),
  executionId: Schema.optional(Schema.String),
  captureMethod: Schema.Finite,
  confidence: Schema.Finite,
});
export type RunTimelineEntry = typeof runTimelineEntrySchema.Type;

export const runTimelineQuerySchema = Schema.Struct({
  fromSequence: Schema.optional(TrimmedNonEmpty),
  toSequence: Schema.optional(TrimmedNonEmpty),
  limit: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(5000)),
  ),
  kinds: Schema.optional(Schema.Array(runTimelineKindSchema).check(Schema.isMinLength(1))),
});

export const runTimelineResponseSchema = Schema.Struct({
  items: Schema.Array(runTimelineEntrySchema),
});

// ---------------------------------------------------------------------------------------------
// Execution record — single raw event (full envelope + provenance)
// ---------------------------------------------------------------------------------------------

export const runEventParamsSchema = Schema.Struct({
  runId: TrimmedNonEmpty,
  sequence: TrimmedNonEmpty,
});

export const runEventSchema = Schema.Struct({
  eventId: Schema.String,
  runId: Schema.String,
  runtimeId: Schema.String,
  executionId: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  processId: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
  schemaVersion: Schema.Finite,
  sequence: Schema.String,
  observedAt: Schema.String,
  monotonicTimestamp: Schema.String,
  captureMethod: Schema.Finite,
  confidence: Schema.Finite,
  payloadCase: Schema.String,
  payload: Schema.Unknown,
  ingestedAt: Schema.String,
});
export type RunEvent = typeof runEventSchema.Type;

// ---------------------------------------------------------------------------------------------
// Execution record — scrollback (byte-exact terminal output)
// ---------------------------------------------------------------------------------------------

export const runIoStreamSchema = Schema.Literals(["stdout", "stderr"]);

export const runScrollbackQuerySchema = Schema.Struct({
  processId: TrimmedNonEmpty,
  stream: runIoStreamSchema,
  atSequence: Schema.optional(TrimmedNonEmpty),
});

export const runScrollbackResponseSchema = Schema.Struct({
  processId: Schema.String,
  stream: runIoStreamSchema,
  byteCount: Schema.Finite,
  contentBase64: Schema.String,
});
export type RunScrollback = typeof runScrollbackResponseSchema.Type;

// ---------------------------------------------------------------------------------------------
// Execution record — loss report
// ---------------------------------------------------------------------------------------------

export const runLossSpanSchema = Schema.Struct({
  kind: Schema.Literals(["dropped_event", "sequence_gap", "watch_overflow", "early_close"]),
  fromSequence: Schema.optional(Schema.String),
  toSequence: Schema.optional(Schema.String),
  droppedCount: Schema.optional(Schema.String),
  detectedVia: Schema.Literals(["marker", "gap"]),
  reason: Schema.optional(Schema.String),
});
export type RunLossSpan = typeof runLossSpanSchema.Type;

export const runLossReportSchema = Schema.Struct({
  runId: Schema.String,
  droppedEventCount: Schema.String, // decimal-string uint64
  sequenceGapCount: Schema.Finite,
  watchOverflowCount: Schema.Finite,
  earlyClose: Schema.Boolean,
  spans: Schema.Array(runLossSpanSchema),
});
export type RunLossReport = typeof runLossReportSchema.Type;

// ---------------------------------------------------------------------------------------------
// Run changes — the diff the run produced
// ---------------------------------------------------------------------------------------------

export const runFileChangeSchema = Schema.Struct({
  path: Schema.String,
  change: Schema.Literals(["added", "modified", "deleted", "renamed"]),
  oldPath: Schema.optional(Schema.String),
});
export type RunFileChange = typeof runFileChangeSchema.Type;

export const runChangesResponseSchema = Schema.Struct({
  files: Schema.Array(runFileChangeSchema),
  diff: Schema.String,
});
export type RunChanges = typeof runChangesResponseSchema.Type;
