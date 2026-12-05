import { Context, Effect, Schema } from "effect";

import type { NormalizedEvent } from "../types.js";

const hasExecution = (event: NormalizedEvent): boolean =>
  event.executionId !== undefined && event.executionId.length > 0;

/** A batch split by where its events are stored. */
export interface AttributedBatch {
  /** The events a run's record holds: `attributedRunId` set where a sibling run claims one. */
  readonly attributed: NormalizedEvent[];
  /** Workspace file changes sealantd tied to no execution: no run's record holds them. */
  readonly unassigned: NormalizedEvent[];
}

/**
 * Pure: stamp `attributedRunId` onto each event its resolution map covers, and set apart the file
 * changes no execution claims.
 */
export const attributeBatch = (
  batch: readonly NormalizedEvent[],
  resolutions: ReadonlyMap<string, string>,
): AttributedBatch => {
  const attributed: NormalizedEvent[] = [];
  const unassigned: NormalizedEvent[] = [];
  for (const event of batch) {
    if (event.payloadCase === "fileChange" && !hasExecution(event)) {
      unassigned.push(event);
      continue;
    }
    const runId = event.executionId === undefined ? undefined : resolutions.get(event.executionId);
    attributed.push(runId === undefined ? event : { ...event, attributedRunId: runId });
  }
  return { attributed, unassigned };
};

/** Pure: the distinct execution ids in a batch (the resolver's query set). */
export const collectExecutionIds = (batch: readonly NormalizedEvent[]): Set<string> => {
  const ids = new Set<string>();
  for (const event of batch) {
    if (event.executionId !== undefined && hasExecution(event)) ids.add(event.executionId);
  }
  return ids;
};

/** The runs an execution id could name were not read: the database could not answer. */
export class ExecutionRunLookupError extends Schema.TaggedError<ExecutionRunLookupError>()(
  "ExecutionRunLookupError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

export interface ExecutionRunResolverService {
  /**
   * Map execution ids to run ids valid for attribution alongside `defaultRunId` (same workspace).
   * Unknown / foreign-workspace ids are absent from the result, and that answer stands: a run id
   * is threaded as an execution id only once its run row exists. Fails when the runs could not be
   * read, which says nothing about any id.
   */
  readonly resolve: (input: {
    readonly defaultRunId: string;
    readonly executionIds: ReadonlySet<string>;
  }) => Effect.Effect<ReadonlyMap<string, string>, ExecutionRunLookupError>;
}

export class ExecutionRunResolver extends Context.Service<
  ExecutionRunResolver,
  ExecutionRunResolverService
>()("@sealant/telemetry/attribution/ExecutionRunResolver") {}
