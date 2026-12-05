import {
  SealantDB,
  telemetryEvents,
  telemetryLossSpans,
  telemetryRunEpochs,
  telemetryScrollback,
  telemetryTimeline,
  type TSealantDB,
} from "@sealant/db";
import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, lt, lte, or } from "drizzle-orm";
import { Effect, Layer, Option, Stream } from "effect";

import { ArtifactStore, type ArtifactStoreService } from "../artifact-store/service.js";
import {
  mapTelemetryQueryError,
  TelemetryQueryInvariantError,
  type TelemetryQueryError,
  type TelemetryQueryOperation,
  withTelemetryQueryError,
} from "../errors.js";
import type { LossReport, RunSummary, TimelineEntry } from "../types.js";
import { type ScrollbackChunk, TelemetryQuery, type TelemetryQueryService } from "./service.js";

/** StreamKind numerics: a session's leader writes stdout (pipe mode) or pty output (pty mode). */
const STREAM_KIND_STDOUT = 2;

const STREAM_KIND_PTY_OUTPUT = 5;

/** A daemon session's non-empty output chunks: the rows its output journal has a record for. */
const sessionOutputOf = (runId: string, sessionId: string) =>
  and(
    eq(telemetryScrollback.runId, runId),
    eq(telemetryScrollback.sessionId, sessionId),
    inArray(telemetryScrollback.stream, [STREAM_KIND_STDOUT, STREAM_KIND_PTY_OUTPUT]),
    gt(telemetryScrollback.byteCount, 0n),
  );

/** Whether the session's recorded output names its journal records (sealantd 0.21.0-next.233 on). */
const journaled = (db: TSealantDB, runId: string, sessionId: string) =>
  db
    .select({ eventId: telemetryScrollback.eventId })
    .from(telemetryScrollback)
    .where(and(sessionOutputOf(runId, sessionId), isNotNull(telemetryScrollback.journalSequence)))
    .limit(1)
    .pipe(Effect.map((rows) => rows.length > 0));

/** Scrollback rows with their bytes read from the artifact store; a row without content a hole. */
const resolveChunks = (
  artifacts: ArtifactStoreService,
  runId: string,
  rows: readonly (typeof telemetryScrollback.$inferSelect)[],
  operation: TelemetryQueryOperation,
): Effect.Effect<readonly ScrollbackChunk[], TelemetryQueryError> =>
  Effect.forEach(rows, (row) =>
    Effect.gen(function* () {
      if (row.contentAlgo === null || row.contentHash === null) {
        // A hole (metadata-only capture), surfaced honestly instead of as empty output.
        return {
          sequence: row.sequence,
          stream: row.stream,
          streamOffset: row.streamOffset,
          bytes: new Uint8Array(),
          missing: true,
          journalSequence: row.journalSequence ?? undefined,
        } satisfies ScrollbackChunk;
      }
      const bytes = yield* artifacts
        .get({ runId, algo: row.contentAlgo, hash: row.contentHash })
        .pipe(Effect.mapError((cause) => mapTelemetryQueryError(operation, cause)));
      return {
        sequence: row.sequence,
        stream: row.stream,
        streamOffset: row.streamOffset,
        bytes,
        missing: false,
        journalSequence: row.journalSequence ?? undefined,
      } satisfies ScrollbackChunk;
    }),
  );

export const makeTelemetryQuery = (
  db: TSealantDB,
  artifacts: ArtifactStoreService,
): TelemetryQueryService => ({
  listRuns: (filter) =>
    withTelemetryQueryError(
      "listRuns",
      Effect.gen(function* () {
        const limit = Math.min(Math.max(filter?.limit ?? 25, 1), 100);
        const epochs = yield* db
          .select()
          .from(telemetryRunEpochs)
          .orderBy(desc(telemetryRunEpochs.openedAt))
          .limit(limit);

        return yield* Effect.forEach(epochs, (epoch) =>
          Effect.gen(function* () {
            const [counted] = yield* db
              .select({ value: count() })
              .from(telemetryEvents)
              .where(
                and(
                  eq(telemetryEvents.runId, epoch.runId),
                  eq(telemetryEvents.runtimeId, epoch.runtimeId),
                ),
              );
            return {
              runId: epoch.runId,
              runtimeId: epoch.runtimeId,
              status: epoch.status,
              eventsPersisted: BigInt(counted?.value ?? 0),
              firstSequence: epoch.firstSequence,
              lastSequence: epoch.lastSequence,
            } satisfies RunSummary;
          }),
        );
      }),
    ),

  getTimeline: (runId, options) => {
    const ordered = db
      .select({
        eventId: telemetryTimeline.eventId,
        sequence: telemetryTimeline.sequence,
        kind: telemetryTimeline.kind,
        occurredAt: telemetryTimeline.occurredAt,
        summary: telemetryTimeline.summary,
        refJson: telemetryTimeline.refJson,
        // Correlation + provenance joined from the log (event_id is the PK on both sides).
        processId: telemetryEvents.processId,
        executionId: telemetryEvents.executionId,
        captureMethod: telemetryEvents.captureMethod,
        confidence: telemetryEvents.confidence,
      })
      .from(telemetryTimeline)
      .innerJoin(telemetryEvents, eq(telemetryEvents.eventId, telemetryTimeline.eventId))
      .where(
        and(
          eq(telemetryTimeline.runId, runId),
          ...(options?.fromSequence === undefined
            ? []
            : [gte(telemetryTimeline.sequence, options.fromSequence)]),
          ...(options?.toSequence === undefined
            ? []
            : [lte(telemetryTimeline.sequence, options.toSequence)]),
          ...(options?.cases === undefined || options.cases.length === 0
            ? []
            : [inArray(telemetryTimeline.kind, [...options.cases])]),
        ),
      )
      .orderBy(asc(telemetryTimeline.sequence));
    const bounded = options?.limit === undefined ? ordered : ordered.limit(options.limit);
    return Stream.unwrap(
      withTelemetryQueryError(
        "getTimeline",
        bounded.pipe(
          Effect.map((rows) =>
            Stream.fromIterable(
              rows.map(
                (row): TimelineEntry => ({
                  eventId: row.eventId,
                  sequence: row.sequence,
                  kind: row.kind,
                  occurredAt: row.occurredAt,
                  summary: row.summary,
                  ref: row.refJson,
                  processId: row.processId,
                  executionId: row.executionId,
                  captureMethod: row.captureMethod,
                  confidence: row.confidence,
                }),
              ),
            ),
          ),
        ),
      ),
    );
  },

  getEvent: (runId, sequence) =>
    withTelemetryQueryError(
      "getEvent",
      Effect.gen(function* () {
        const [row] = yield* db
          .select()
          .from(telemetryEvents)
          .where(and(eq(telemetryEvents.runId, runId), eq(telemetryEvents.sequence, sequence)))
          .orderBy(asc(telemetryEvents.runtimeId))
          .limit(1);
        if (row === undefined) {
          return yield* new TelemetryQueryInvariantError({
            operation: "getEvent",
            message: `No event at sequence ${sequence.toString()} for run ${runId}.`,
          });
        }
        return row;
      }),
    ),

  getLossReport: (runId) =>
    withTelemetryQueryError(
      "getLossReport",
      Effect.gen(function* () {
        const spans = yield* db
          .select()
          .from(telemetryLossSpans)
          .where(eq(telemetryLossSpans.runId, runId))
          .orderBy(asc(telemetryLossSpans.detectedAt));

        let droppedEventCount = 0n;
        let sequenceGapCount = 0;
        let watchOverflowCount = 0;
        let earlyClose = false;
        for (const span of spans) {
          if (span.kind === "dropped_event") {
            droppedEventCount += span.droppedCount ?? 0n;
          } else if (span.kind === "sequence_gap") {
            sequenceGapCount += 1;
          } else if (span.kind === "watch_overflow") {
            watchOverflowCount += 1;
          } else if (span.kind === "early_close") {
            earlyClose = true;
          }
        }

        return {
          runId,
          droppedEventCount,
          sequenceGapCount,
          watchOverflowCount,
          earlyClose,
          spans: spans.map((span) => ({
            kind: span.kind,
            fromSequence: span.fromSequence,
            toSequence: span.toSequence,
            droppedCount: span.droppedCount,
            detectedVia: span.detectedVia,
            reason: span.reason,
          })),
        } satisfies LossReport;
      }),
    ),

  reconstructScrollback: (runId, processId, stream, atSequence) =>
    Stream.unwrap(
      withTelemetryQueryError(
        "reconstructScrollback",
        db
          .select()
          .from(telemetryScrollback)
          .where(
            and(
              eq(telemetryScrollback.runId, runId),
              eq(telemetryScrollback.processId, processId),
              eq(telemetryScrollback.stream, stream),
              lte(telemetryScrollback.sequence, atSequence),
            ),
          )
          .orderBy(asc(telemetryScrollback.streamOffset))
          .pipe(
            Effect.map((rows) =>
              Stream.fromIterable(rows).pipe(
                Stream.mapEffect((row) =>
                  row.contentAlgo === null || row.contentHash === null
                    ? Effect.succeed(new Uint8Array())
                    : artifacts
                        .get({ runId, algo: row.contentAlgo, hash: row.contentHash })
                        .pipe(
                          Effect.mapError((cause) =>
                            mapTelemetryQueryError("reconstructScrollback", cause),
                          ),
                        ),
                ),
              ),
            ),
          ),
      ),
    ),
  scrollbackChunks: (runId, stream, options) =>
    withTelemetryQueryError(
      "scrollbackChunks",
      Effect.gen(function* () {
        const limit = Math.min(Math.max(options?.limit ?? 5000, 1), 10_000);
        const rows = yield* db
          .select()
          .from(telemetryScrollback)
          .where(
            and(
              eq(telemetryScrollback.runId, runId),
              typeof stream === "number"
                ? eq(telemetryScrollback.stream, stream)
                : inArray(telemetryScrollback.stream, [...stream]),
              ...(options?.processId === undefined
                ? []
                : [eq(telemetryScrollback.processId, options.processId)]),
              ...(options?.sessionId === undefined
                ? []
                : [eq(telemetryScrollback.sessionId, options.sessionId)]),
              ...(options?.fromSequence === undefined
                ? []
                : [gte(telemetryScrollback.sequence, options.fromSequence)]),
              ...(options?.toSequence === undefined
                ? []
                : [lte(telemetryScrollback.sequence, options.toSequence)]),
            ),
          )
          .orderBy(asc(telemetryScrollback.sequence))
          .limit(limit);

        return yield* resolveChunks(artifacts, runId, rows, "scrollbackChunks");
      }),
    ),

  sessionOutput: (runId, sessionId, options) =>
    withTelemetryQueryError(
      "sessionOutput",
      Effect.gen(function* () {
        const limit = Math.min(Math.max(options.limit ?? 500, 1), 10_000);
        const rows = yield* db
          .select()
          .from(telemetryScrollback)
          .where(
            and(
              sessionOutputOf(runId, sessionId),
              ...(options.fromSequence === undefined
                ? []
                : [gte(telemetryScrollback.sequence, options.fromSequence)]),
            ),
          )
          .orderBy(asc(telemetryScrollback.sequence))
          .limit(limit);
        return yield* resolveChunks(artifacts, runId, rows, "sessionOutput");
      }),
    ),

  sessionOutputOrdinal: (runId, sessionId, sequence) =>
    withTelemetryQueryError(
      "sessionOutputOrdinal",
      Effect.gen(function* () {
        if (yield* journaled(db, runId, sessionId)) {
          const [at] = yield* db
            .select({ journalSequence: telemetryScrollback.journalSequence })
            .from(telemetryScrollback)
            .where(
              and(
                sessionOutputOf(runId, sessionId),
                isNotNull(telemetryScrollback.journalSequence),
                gte(telemetryScrollback.sequence, sequence),
              ),
            )
            .orderBy(asc(telemetryScrollback.sequence))
            .limit(1);
          if (at?.journalSequence != null) return at.journalSequence;
          const [before] = yield* db
            .select({ journalSequence: telemetryScrollback.journalSequence })
            .from(telemetryScrollback)
            .where(
              and(
                sessionOutputOf(runId, sessionId),
                isNotNull(telemetryScrollback.journalSequence),
                lt(telemetryScrollback.sequence, sequence),
              ),
            )
            .orderBy(desc(telemetryScrollback.sequence))
            .limit(1);
          return before?.journalSequence == null ? 0n : before.journalSequence + 1n;
        }
        const [row] = yield* db
          .select({ value: count() })
          .from(telemetryScrollback)
          .where(
            and(sessionOutputOf(runId, sessionId), lt(telemetryScrollback.sequence, sequence)),
          );
        return BigInt(row?.value ?? 0);
      }),
    ),

  sessionOutputSequenceAt: (runId, sessionId, ordinal) =>
    withTelemetryQueryError(
      "sessionOutputSequenceAt",
      Effect.gen(function* () {
        if (yield* journaled(db, runId, sessionId)) {
          const [row] = yield* db
            .select({ sequence: telemetryScrollback.sequence })
            .from(telemetryScrollback)
            .where(
              and(
                sessionOutputOf(runId, sessionId),
                gte(telemetryScrollback.journalSequence, ordinal),
              ),
            )
            .orderBy(asc(telemetryScrollback.journalSequence))
            .limit(1);
          return Option.fromNullishOr(row?.sequence);
        }
        // Recorded without journal sequences: the `ordinal`th chunk is journal record `ordinal`.
        const [row] = yield* db
          .select({ sequence: telemetryScrollback.sequence })
          .from(telemetryScrollback)
          .where(sessionOutputOf(runId, sessionId))
          .orderBy(asc(telemetryScrollback.sequence))
          .offset(Number(ordinal))
          .limit(1);
        return Option.fromNullishOr(row?.sequence);
      }),
    ),

  sessionOutputJournaled: (runId, sessionId) =>
    withTelemetryQueryError("sessionOutputJournaled", journaled(db, runId, sessionId)),

  hasMissingEvents: (runId) =>
    withTelemetryQueryError(
      "hasMissingEvents",
      Effect.gen(function* () {
        const [row] = yield* db
          .select({ id: telemetryLossSpans.id })
          .from(telemetryLossSpans)
          .where(
            and(
              eq(telemetryLossSpans.runId, runId),
              or(
                eq(telemetryLossSpans.kind, "sequence_gap"),
                and(
                  eq(telemetryLossSpans.kind, "dropped_event"),
                  isNotNull(telemetryLossSpans.droppedCount),
                ),
              ),
            ),
          )
          .limit(1);
        return row !== undefined;
      }),
    ),

  maxSequence: (runId) =>
    withTelemetryQueryError(
      "maxSequence",
      Effect.gen(function* () {
        const [row] = yield* db
          .select({ sequence: telemetryEvents.sequence })
          .from(telemetryEvents)
          .where(eq(telemetryEvents.runId, runId))
          .orderBy(desc(telemetryEvents.sequence))
          .limit(1);
        return row?.sequence ?? 0n;
      }),
    ),

  hasEpoch: (runId) =>
    withTelemetryQueryError(
      "hasEpoch",
      Effect.gen(function* () {
        const [row] = yield* db
          .select({ runId: telemetryRunEpochs.runId })
          .from(telemetryRunEpochs)
          .where(eq(telemetryRunEpochs.runId, runId))
          .limit(1);
        return row !== undefined;
      }),
    ),
});

export const make: Effect.Effect<TelemetryQuery["Service"], never, SealantDB | ArtifactStore> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const artifacts = yield* ArtifactStore;
    return makeTelemetryQuery(db, artifacts);
  });

export const layer: Layer.Layer<TelemetryQuery, never, SealantDB | ArtifactStore> = Layer.effect(
  TelemetryQuery,
  make,
);
