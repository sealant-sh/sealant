import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { Effect, Layer } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import { SealantDB } from "../../client/service.js";
import { runExecDispatches, runs, type NewRun, type Run } from "../../schema.js";
import { describeArguments } from "../../withheld-arguments.js";
import { type CreateRunInput, RunRepo, type RunRepoError, RunRepoInvariantError, runRepoOperationSchema, type RunRepoService, RunRepoUnexpectedError } from "./service.js";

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

const withRunRepoError = <A, E>(
  operation: RunRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, RunRepoError> => {
  return effect.pipe(Effect.mapError((cause) => mapRunRepoError(operation, cause)));
};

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

export const make: Effect.Effect<RunRepo["Service"], never, SealantDB> = Effect.gen(function* () {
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
  });

export const layer: Layer.Layer<RunRepo, never, SealantDB> = Layer.effect(RunRepo, make);
