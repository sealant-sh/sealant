/**
 * RunRepo — data access for `runs` (one HARNESS EXECUTION; the SDK's `harness.run()`). A run owns the
 * execution record: the telemetry tables key their `run_id` FK to `runs.id`. This repo is the bottom
 * of the run-detail read path (RunRepo -> api-contracts -> apps/api -> SDK). Mirrors the
 * `WorkspaceAttemptRepo` idiom: a `Context.Service` whose methods return `Effect`s on a typed
 * `TaggedError` channel, wired with `Layer.effect`.
 */
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { Context, Effect, Layer, Schema } from "effect";
import type { SqlError } from "effect/sql/SqlError";

import { SealantDB } from "../client.js";
import {
  runExecDispatches,
  runs,
  type NewRun,
  type Run,
  type RunExecCommandRecord,
  type RunExecDispatchTrace,
  type RunFileChange,
  type RunMode,
  type RunStatus,
} from "../schema.js";
import { describeArguments } from "../withheld-arguments.js";

export interface CreateRunInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly harnessId: string;
  readonly mode?: RunMode;
  readonly prompt?: string;
  readonly attemptId?: string;
  /** The resolved server-side invocation, persisted so the run is self-describing. */
  readonly command?: RunExecCommandRecord;
  /** Opaque caller correlation bag, stored verbatim and echoed on reads. */
  readonly metadata?: Record<string, unknown>;
  /** The Linux user the run's processes start as (a login name or a uid); absent: the workspace's. */
  readonly processUser?: string;
  /**
   * The run's execution, for a run the worker executes: written in the same transaction as the run,
   * so the run is never `queued` without it, and neither is written when either fails.
   */
  readonly dispatch?: RunExecDispatchInput;
}

/** What a worker executes for a run (`run_exec_dispatches`), as the run is created. */
export interface RunExecDispatchInput {
  /** The message kind; a worker claims only kinds it can read. */
  readonly kind: string;
  /** The message the worker parses at its claim; cleared once the run starts. */
  readonly payload: object;
  /** The creating request's trace, which the run's execution continues. */
  readonly trace?: RunExecDispatchTrace | undefined;
}

/** A create that carries the caller's idempotency key (see `RunRepoService.createRunOnce`). */
export interface CreateRunOnceInput extends CreateRunInput {
  readonly idempotencyKey: string;
}

/** What `createRunOnce` answered: the run, and whether an earlier create with the key made it. */
export interface CreatedRun {
  readonly run: Run;
  readonly replayed: boolean;
}

export interface MarkRunRunningInput {
  readonly id: string;
  readonly startedAt?: Date;
}

export interface ClaimRunForExecInput {
  readonly id: string;
  readonly startedAt?: Date;
}

/**
 * The queued→running transition as a CLAIM: exactly one caller gets `claimed`, every other
 * delivery of the same run learns what state it actually found. The queue is at-least-once —
 * without this, a redelivered run-exec job re-runs the harness against the workspace.
 */
export type RunExecClaim =
  | { readonly outcome: "claimed"; readonly run: Run }
  | { readonly outcome: "already-running"; readonly run: Run }
  | { readonly outcome: "terminal"; readonly run: Run }
  | { readonly outcome: "not-found" };

/**
 * How a completed run's program ended, as far as anything recorded it: exactly one of an exit
 * code, the signal that ended it, or that nothing recorded how it ended. A run never gets an exit
 * code it did not have.
 */
export type RunExit =
  /** It exited with this code. */
  | { readonly exitCode: number; readonly exitSignal?: never; readonly exitUnrecorded?: never }
  /** A signal ended it (its POSIX number): it has no exit code. */
  | { readonly exitSignal: number; readonly exitCode?: never; readonly exitUnrecorded?: never }
  /** Nothing recorded how it ended, such as a session closed before its exit arrived. */
  | { readonly exitUnrecorded: true; readonly exitCode?: never; readonly exitSignal?: never };

export type MarkRunCompletedInput = RunExit & {
  readonly id: string;
  readonly finishedAt?: Date;
  readonly diff?: string;
  readonly changedFiles?: readonly RunFileChange[];
  /** Reading the run's changes ran and failed: recorded, so it is never read as "no changes". */
  readonly changesReadFailed?: boolean;
};

export interface MarkRunFailedInput {
  readonly id: string;
  readonly exitCode?: number;
  readonly errorMessage?: string;
  readonly finishedAt?: Date;
  readonly diff?: string;
  readonly changedFiles?: readonly RunFileChange[];
  /** Reading the run's changes ran and failed. */
  readonly changesReadFailed?: boolean;
}

export interface ListRunsInput {
  readonly ownerUserId?: string;
  readonly workspaceId?: string;
  readonly statuses?: readonly RunStatus[];
  readonly limit?: number;
}

/** A running interactive run: its id and the workspace whose runtime it runs on. */
export interface RunningInteractiveRun {
  readonly id: string;
  readonly workspaceId: string;
}

const runRepoOperationSchema = Schema.Literals([
  "createRun",
  "createRunOnce",
  "getRunById",
  "getRunByIdempotencyKey",
  "listRuns",
  "listRunningInteractiveRuns",
  "markRunRunning",
  "claimRunForExec",
  "markRunCompleted",
  "markRunFailed",
]);

export class RunRepoInvariantError extends Schema.TaggedError<RunRepoInvariantError>()(
  "RunRepoInvariantError",
  {
    operation: runRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class RunRepoUnexpectedError extends Schema.TaggedError<RunRepoUnexpectedError>()(
  "RunRepoUnexpectedError",
  {
    operation: runRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const runRepoErrorSchema = Schema.Union([RunRepoInvariantError, RunRepoUnexpectedError]);

export type RunRepoError = typeof runRepoErrorSchema.Type;

type RunRepoOperation = typeof runRepoOperationSchema.Type;

const mapRunRepoError = (operation: RunRepoOperation, cause: unknown): RunRepoError => {
  if (cause instanceof RunRepoInvariantError || cause instanceof RunRepoUnexpectedError) {
    return cause;
  }

  return new RunRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

const withRunRepoError = <A>(
  operation: RunRepoOperation,
  effect: Effect.Effect<A, unknown>,
): Effect.Effect<A, RunRepoError> => {
  return effect.pipe(Effect.mapError((cause) => mapRunRepoError(operation, cause)));
};

export interface RunRepoService {
  readonly createRun: (input: CreateRunInput) => Effect.Effect<Run, RunRepoError>;
  /**
   * Creates the run, or answers the run of the same owner an earlier create with the same key
   * made (`replayed`), when two creates with one key race. Nothing about the existing run changes.
   */
  readonly createRunOnce: (input: CreateRunOnceInput) => Effect.Effect<CreatedRun, RunRepoError>;
  readonly getRunById: (id: string) => Effect.Effect<Run | undefined, RunRepoError>;
  /** The owner's run that a create with this idempotency key made. */
  readonly getRunByIdempotencyKey: (input: {
    readonly ownerUserId: string;
    readonly idempotencyKey: string;
  }) => Effect.Effect<Run | undefined, RunRepoError>;
  readonly listRuns: (input?: ListRunsInput) => Effect.Effect<readonly Run[], RunRepoError>;
  /**
   * Every running interactive run, of every owner, oldest first: the runs whose telemetry is
   * recorded live. Not capped: a live session past the newest hundred running runs is still listed.
   */
  readonly listRunningInteractiveRuns: () => Effect.Effect<
    readonly RunningInteractiveRun[],
    RunRepoError
  >;
  readonly markRunRunning: (input: MarkRunRunningInput) => Effect.Effect<Run | null, RunRepoError>;
  readonly claimRunForExec: (
    input: ClaimRunForExecInput,
  ) => Effect.Effect<RunExecClaim, RunRepoError>;
  /**
   * Completes a run that has not settled (queued or running), and answers `null` for one that
   * has: a run already failed, such as one reaped after its worker's lease lapsed, stays failed.
   */
  readonly markRunCompleted: (
    input: MarkRunCompletedInput,
  ) => Effect.Effect<Run | null, RunRepoError>;
  /**
   * Fails a run that has not settled (queued or running), and answers `null` for one that has: a
   * completion whose answer was lost is never written over as a failure.
   */
  readonly markRunFailed: (input: MarkRunFailedInput) => Effect.Effect<Run | null, RunRepoError>;
}

export class RunRepo extends Context.Service<RunRepo, RunRepoService>()("@sealant/db/RunRepo") {}

const newRun = (input: CreateRunInput): NewRun => ({
  id: input.id,
  workspaceId: input.workspaceId,
  ownerUserId: input.ownerUserId,
  harnessId: input.harnessId,
  ...(input.mode === undefined ? {} : { mode: input.mode }),
  ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
  ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
  // The executable and cwd only: the arguments are withheld (withheld-arguments.ts).
  ...(input.command === undefined
    ? {}
    : {
        command: {
          executable: input.command.executable,
          args: [],
          ...(input.command.args.length === 0 ? {} : describeArguments(input.command.args)),
          ...(input.command.cwd === undefined ? {} : { cwd: input.command.cwd }),
        },
      }),
  ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
  ...(input.processUser === undefined ? {} : { processUser: input.processUser }),
});

export const RunRepoLive = Layer.effect(
  RunRepo,
  Effect.gen(function* () {
    const db = yield* SealantDB;

    const getRunByIdempotencyKey = Effect.fnUntraced(function* (input: {
      readonly ownerUserId: string;
      readonly idempotencyKey: string;
    }) {
      const [run] = yield* db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.ownerUserId, input.ownerUserId),
            eq(runs.idempotencyKey, input.idempotencyKey),
          ),
        )
        .limit(1);
      return run;
    });

    /**
     * `insert`, and with a dispatch the dispatch beside the run it made, in one transaction (joined
     * when one is already open). An insert that made no run (an idempotent replay) writes none.
     */
    const withDispatch = <A extends Run | undefined, E>(
      input: CreateRunInput,
      insert: Effect.Effect<A, E>,
    ): Effect.Effect<A, E | SqlError> => {
      const dispatch = input.dispatch;
      if (dispatch === undefined) return insert;
      return db.transaction(() =>
        Effect.gen(function* () {
          const run = yield* insert;
          if (run === undefined) return run;
          yield* db.insert(runExecDispatches).values({
            runId: run.id,
            kind: dispatch.kind,
            payload: dispatch.payload,
            ...(dispatch.trace === undefined ? {} : { trace: dispatch.trace }),
            wokenAt: run.createdAt,
            createdAt: run.createdAt,
          });
          return run;
        }),
      );
    };

    return {
      createRun: (input) =>
        withRunRepoError(
          "createRun",
          withDispatch(
            input,
            Effect.gen(function* () {
              const [run] = yield* db.insert(runs).values(newRun(input)).returning();

              if (run === undefined) {
                return yield* new RunRepoInvariantError({
                  operation: "createRun",
                  message: "Failed to create run.",
                });
              }

              return run;
            }),
          ),
        ),

      createRunOnce: (input) =>
        withRunRepoError(
          "createRunOnce",
          Effect.gen(function* () {
            const created = yield* withDispatch(
              input,
              db
                .insert(runs)
                .values({ ...newRun(input), idempotencyKey: input.idempotencyKey })
                .onConflictDoNothing({ target: [runs.ownerUserId, runs.idempotencyKey] })
                .returning()
                .pipe(Effect.map(([run]) => run)),
            );
            if (created !== undefined) {
              return { run: created, replayed: false };
            }

            const existing = yield* getRunByIdempotencyKey(input);
            if (existing === undefined) {
              return yield* new RunRepoInvariantError({
                operation: "createRunOnce",
                message: "The run's idempotency key conflicted, and no run holds it.",
              });
            }
            return { run: existing, replayed: true };
          }),
        ),

      getRunById: (id) =>
        withRunRepoError(
          "getRunById",
          Effect.gen(function* () {
            const [run] = yield* db.select().from(runs).where(eq(runs.id, id)).limit(1);
            return run;
          }),
        ),

      getRunByIdempotencyKey: (input) =>
        withRunRepoError("getRunByIdempotencyKey", getRunByIdempotencyKey(input)),

      listRuns: (input = {}) =>
        withRunRepoError(
          "listRuns",
          Effect.gen(function* () {
            const whereClauses = [
              ...(input.ownerUserId === undefined ? [] : [eq(runs.ownerUserId, input.ownerUserId)]),
              ...(input.workspaceId === undefined ? [] : [eq(runs.workspaceId, input.workspaceId)]),
              ...(input.statuses === undefined || input.statuses.length === 0
                ? []
                : [inArray(runs.status, [...input.statuses])]),
            ];

            if (whereClauses.length === 0) {
              return yield* db
                .select()
                .from(runs)
                .orderBy(desc(runs.createdAt))
                .limit(input.limit ?? 100);
            }

            return yield* db
              .select()
              .from(runs)
              .where(and(...whereClauses))
              .orderBy(desc(runs.createdAt))
              .limit(input.limit ?? 100);
          }),
        ),

      listRunningInteractiveRuns: () =>
        withRunRepoError(
          "listRunningInteractiveRuns",
          db
            .select({ id: runs.id, workspaceId: runs.workspaceId })
            .from(runs)
            .where(and(eq(runs.status, "running"), eq(runs.mode, "interactive")))
            .orderBy(asc(runs.createdAt)),
        ),

      markRunRunning: (input) =>
        withRunRepoError(
          "markRunRunning",
          Effect.gen(function* () {
            const [run] = yield* db
              .update(runs)
              .set({ status: "running", startedAt: input.startedAt ?? new Date() })
              .where(eq(runs.id, input.id))
              .returning();
            return run ?? null;
          }),
        ),

      claimRunForExec: (input) =>
        withRunRepoError(
          "claimRunForExec",
          Effect.gen(function* () {
            // The status guard in the WHERE is the claim: a redelivery (or a racing consumer)
            // updates zero rows instead of stomping a run that already started or finished.
            const [claimed] = yield* db
              .update(runs)
              .set({ status: "running", startedAt: input.startedAt ?? new Date() })
              .where(and(eq(runs.id, input.id), eq(runs.status, "queued")))
              .returning();
            if (claimed !== undefined) {
              return { outcome: "claimed", run: claimed } as const;
            }
            const [existing] = yield* db.select().from(runs).where(eq(runs.id, input.id)).limit(1);
            if (existing === undefined) {
              return { outcome: "not-found" } as const;
            }
            // Anything non-terminal maps to already-running: whatever state lost us the claim,
            // the fail-safe answer is "someone else owns this run", never a second execution.
            return existing.status === "completed" ||
              existing.status === "failed" ||
              existing.status === "cancelled"
              ? ({ outcome: "terminal", run: existing } as const)
              : ({ outcome: "already-running", run: existing } as const);
          }),
        ),

      markRunCompleted: (input) =>
        withRunRepoError(
          "markRunCompleted",
          Effect.gen(function* () {
            const [run] = yield* db
              .update(runs)
              .set({
                status: "completed",
                exitCode: input.exitCode ?? null,
                exitSignal: input.exitSignal ?? null,
                finishedAt: input.finishedAt ?? new Date(),
                ...(input.diff === undefined ? {} : { diff: input.diff }),
                ...(input.changedFiles === undefined
                  ? {}
                  : { changedFiles: [...input.changedFiles] }),
                ...(input.changesReadFailed === true ? { changesReadFailedAt: new Date() } : {}),
              })
              // Only a run that has not settled: a run already failed (a reaped lease, a lost
              // worker) or cancelled is never rewritten as completed.
              .where(and(eq(runs.id, input.id), inArray(runs.status, ["queued", "running"])))
              .returning();
            return run ?? null;
          }),
        ),

      markRunFailed: (input) =>
        withRunRepoError(
          "markRunFailed",
          Effect.gen(function* () {
            const [run] = yield* db
              .update(runs)
              .set({
                status: "failed",
                ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
                ...(input.errorMessage === undefined ? {} : { errorMessage: input.errorMessage }),
                finishedAt: input.finishedAt ?? new Date(),
                ...(input.diff === undefined ? {} : { diff: input.diff }),
                ...(input.changedFiles === undefined
                  ? {}
                  : { changedFiles: [...input.changedFiles] }),
                ...(input.changesReadFailed === true ? { changesReadFailedAt: new Date() } : {}),
              })
              .where(and(eq(runs.id, input.id), inArray(runs.status, ["queued", "running"])))
              .returning();
            return run ?? null;
          }),
        ),
    } satisfies RunRepoService;
  }),
);
