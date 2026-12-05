import { type TelemetryEvent } from "@sealant/db";
import { Context, Effect, Option, Stream } from "effect";

import { type TelemetryQueryError } from "../errors.js";
import type { LossReport, PayloadCase, RunSummary, TimelineEntry } from "../types.js";

export interface GetTimelineOptions {
  readonly fromSequence?: bigint;
  readonly toSequence?: bigint;
  readonly cases?: readonly PayloadCase[];
  /** At most this many entries, the lowest sequences first; every match when omitted. */
  readonly limit?: number;
}

export interface ScrollbackRangeOptions {
  /** Restrict to one process (omit to select by session or run-wide). */
  readonly processId?: string;
  /** Restrict to one daemon session (interactive PTY output). */
  readonly sessionId?: string;
  /** Inclusive lower sequence bound. */
  readonly fromSequence?: bigint;
  /** Inclusive upper sequence bound. */
  readonly toSequence?: bigint;
  /** Maximum chunks returned (default 5000). */
  readonly limit?: number;
}

/** One recorded output chunk with its bytes resolved and its resume cursor (the sequence). */
export interface ScrollbackChunk {
  readonly sequence: bigint;
  readonly stream: number;
  readonly streamOffset: bigint;
  readonly bytes: Uint8Array;
  /** True when the chunk's content was not recorded (metadata-only) — a hole, not empty output. */
  readonly missing: boolean;
  /**
   * A session's output: the journal record holding these bytes, as the daemon named it; undefined
   * for output recorded from a daemon that did not (its record is found by counting).
   */
  readonly journalSequence: bigint | undefined;
}

export interface TelemetryQueryService {
  readonly listRuns: (filter?: {
    readonly limit?: number;
  }) => Effect.Effect<readonly RunSummary[], TelemetryQueryError>;
  readonly getTimeline: (
    runId: string,
    options?: GetTimelineOptions,
  ) => Stream.Stream<TimelineEntry, TelemetryQueryError>;
  readonly getEvent: (
    runId: string,
    sequence: bigint,
  ) => Effect.Effect<TelemetryEvent, TelemetryQueryError>;
  readonly getLossReport: (runId: string) => Effect.Effect<LossReport, TelemetryQueryError>;
  /** Byte-exact scrollback for `(processId, stream)` up to `atSequence`, ordered by `streamOffset`. */
  readonly reconstructScrollback: (
    runId: string,
    processId: string,
    stream: number,
    atSequence: bigint,
  ) => Stream.Stream<Uint8Array, TelemetryQueryError>;
  /**
   * Byte-exact recorded output chunks for a run, by SEQUENCE RANGE — the resumable read behind
   * session reattach and the live SSE tail. Ordered by sequence (the durable cursor); each chunk
   * carries its sequence so a reader resumes with `lastSequence + 1n`. `stream` is the numeric
   * `StreamKind` (stdout 2, stderr 3, ptyOutput 5); an array reads several kinds in one
   * sequence-ordered pass (a session records pty output OR plain stdout, never both — callers
   * that serve "the session's output" pass both kinds and the store answers with whichever
   * exists).
   */
  readonly scrollbackChunks: (
    runId: string,
    stream: number | readonly number[],
    options?: ScrollbackRangeOptions,
  ) => Effect.Effect<readonly ScrollbackChunk[], TelemetryQueryError>;
  /**
   * A daemon session's recorded output: the run's non-empty stdout and pty-output chunks of that
   * session (a session records one kind or the other), by telemetry sequence from `fromSequence`.
   *
   * Each chunk names the session output journal record that holds it (`journalSequence`), so a
   * journal cursor older than the daemon's retained journal is read from here exactly, whatever
   * the record lost. Output recorded from a daemon that named no journal record falls back to
   * counting: the `n`th chunk (from 0) is journal record `n`, as long as the run's record lost no
   * events ({@link TelemetryQueryService.hasMissingEvents}).
   */
  readonly sessionOutput: (
    runId: string,
    sessionId: string,
    options: { readonly fromSequence?: bigint; readonly limit?: number },
  ) => Effect.Effect<readonly ScrollbackChunk[], TelemetryQueryError>;
  /**
   * The journal record the session's output at telemetry `sequence` (or the first after it) is:
   * its recorded journal sequence, else, past the last recorded chunk, the record after that one;
   * for output recorded without journal sequences, how many of the session's chunks precede it.
   */
  readonly sessionOutputOrdinal: (
    runId: string,
    sessionId: string,
    sequence: bigint,
  ) => Effect.Effect<bigint, TelemetryQueryError>;
  /**
   * The telemetry sequence of the session's first recorded output chunk at journal record
   * `ordinal` or after it (journal sequences), or of its `ordinal`th chunk (output recorded
   * without them); none when nothing is recorded from there.
   */
  readonly sessionOutputSequenceAt: (
    runId: string,
    sessionId: string,
    ordinal: bigint,
  ) => Effect.Effect<Option.Option<bigint>, TelemetryQueryError>;
  /**
   * Whether the session's recorded output names its journal records: then its journal numbering
   * holds whatever the run's record lost, and a gap in it is output the record does not have.
   */
  readonly sessionOutputJournaled: (
    runId: string,
    sessionId: string,
  ) => Effect.Effect<boolean, TelemetryQueryError>;
  /**
   * Whether events are missing from the run's record: a sequence gap, or events the daemon
   * reported dropping. Output content the run's budget withheld does not count: its chunks keep
   * their place in the record as holes.
   */
  readonly hasMissingEvents: (runId: string) => Effect.Effect<boolean, TelemetryQueryError>;
  /** Highest ingested sequence for a run ("0" when nothing is ingested yet) — the resume cursor. */
  readonly maxSequence: (runId: string) => Effect.Effect<bigint, TelemetryQueryError>;
  /**
   * Whether an ingest epoch exists for the run — i.e. a telemetry ingester holds (or held) a live
   * connection for it. Session creation awaits this BEFORE opening the PTY so the recording starts
   * at byte zero (the live-tail protocol has no replay; attaching late is head-loss).
   */
  readonly hasEpoch: (runId: string) => Effect.Effect<boolean, TelemetryQueryError>;
}

export class TelemetryQuery extends Context.Service<TelemetryQuery, TelemetryQueryService>()(
  "@sealant/telemetry/query/TelemetryQuery",
) {}
