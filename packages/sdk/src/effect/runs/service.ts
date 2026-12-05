/**
 * `Runs`: a run's record and its lifecycle as Effects, in the contract's wire types. A run is read
 * as the acting owner (`ActingOwner`, else the configured owner).
 */
import type { Run, RunChangesResponse, TimelineEntry } from "@sealant/api-contracts";
import { Context, type Duration, type Effect, type Stream } from "effect";

import type { EndpointError } from "../endpoint.js";
import type { SealantWaitTimeoutError } from "../errors.js";

export interface TimelineOptions {
  /** The first sequence to read (inclusive). Default: the record's start. */
  readonly from?: bigint | undefined;
  /** Only these event kinds, e.g. `["processStarted", "processExited"]`. */
  readonly kinds?: ReadonlyArray<string> | undefined;
}

export interface WaitOptions {
  /** Fail with `SealantWaitTimeoutError` (`run_wait_timeout`) once this passes. Default: no bound. */
  readonly timeout?: Duration.Input | undefined;
}

export interface StreamOptions {
  /** The first sequence to read (inclusive). Default: the record's start. */
  readonly from?: bigint | undefined;
  /**
   * Fail with `SealantWaitTimeoutError` (`run_stream_timeout`) once this passes with the run
   * still going. Default: no bound; the stream follows the run for as long as it lives.
   */
  readonly timeout?: Duration.Input | undefined;
}

export type RunReadError = EndpointError<"runs", "getRun">;
export type TimelineReadError = EndpointError<"runs", "getRunTimeline">;

export interface RunsShape {
  readonly get: (runId: string) => Effect.Effect<Run, RunReadError>;
  /** One page of the run's record from `from`. */
  readonly timeline: (
    runId: string,
    options?: TimelineOptions,
  ) => Effect.Effect<ReadonlyArray<TimelineEntry>, TimelineReadError>;
  /** The files the run changed, once it is terminal. */
  readonly changes: (
    runId: string,
  ) => Effect.Effect<RunChangesResponse, EndpointError<"runs", "getRunChanges">>;
  /**
   * Waits until the run is completed, failed or cancelled, woken by its `run.status` events, and
   * answers with it. A failed run is an answer, not an error.
   */
  readonly wait: (
    runId: string,
    options?: WaitOptions,
  ) => Effect.Effect<Run, RunReadError | SealantWaitTimeoutError>;
  /**
   * The run's record as it is written: every entry from `from`, then each new one, until the run
   * is terminal and every entry written as it ended has been read, however many pages that takes. New entries are not pushed,
   * so while the run is going the record is read every half second; its end is pushed.
   */
  readonly stream: (
    runId: string,
    options?: StreamOptions,
  ) => Stream.Stream<TimelineEntry, RunReadError | TimelineReadError | SealantWaitTimeoutError>;
}

export class Runs extends Context.Service<Runs, RunsShape>()("@sealant/sdk/effect/runs/Runs") {}
