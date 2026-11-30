/**
 * Per-event run attribution — the seam that lets ONE daemon telemetry stream feed MANY runs.
 *
 * Clients that start work in a workspace (the run-exec worker for harness runs, the SSH gateway for
 * interactive sessions) thread their run id through the daemon as the `execution_id`, and the
 * daemon stamps it on every descendant event. At ingest, an event whose `executionId` names a run
 * in the SAME workspace as the connection's default run is attributed to that run; everything else
 * (daemon boot, heartbeats, untagged executions) falls back to the default run — exactly the
 * pre-attribution behavior — except a workspace file change with no execution id. sealantd names
 * the execution behind a file change only while exactly one runs; with several, or none (a
 * background write), it names none, and no run can claim the change: it stays unassigned, and no
 * run's record holds it.
 *
 * The workspace check is the authorization boundary: execution ids are client-supplied inside the
 * workspace, so without it a process could label its events into another workspace's run.
 */
import { runs, SealantDB, type TSealantDB } from "@sealant/db";
import { eq, inArray } from "drizzle-orm";
import { Context, Effect, Layer, Schema } from "effect";

import type { NormalizedEvent } from "./types.js";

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
>()("@sealant/telemetry/ExecutionRunResolver") {}

export const makeExecutionRunResolver = (db: TSealantDB): ExecutionRunResolverService => ({
  resolve: (input) =>
    Effect.gen(function* () {
      const ids = [...input.executionIds];
      if (ids.length === 0) {
        return new Map<string, string>();
      }
      const [defaultRun] = yield* db
        .select({ workspaceId: runs.workspaceId })
        .from(runs)
        .where(eq(runs.id, input.defaultRunId))
        .limit(1);
      if (defaultRun === undefined) {
        return new Map<string, string>();
      }
      const candidates = yield* db
        .select({ id: runs.id, workspaceId: runs.workspaceId })
        .from(runs)
        .where(inArray(runs.id, ids));
      return new Map(
        candidates
          .filter((candidate) => candidate.workspaceId === defaultRun.workspaceId)
          .map((candidate) => [candidate.id, candidate.id]),
      );
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ExecutionRunLookupError({
            message: "Could not read the runs execution ids name.",
            cause,
          }),
      ),
    ),
});

export const ExecutionRunResolverLive = Layer.effect(
  ExecutionRunResolver,
  Effect.gen(function* () {
    const db = yield* SealantDB;
    return makeExecutionRunResolver(db);
  }),
);
