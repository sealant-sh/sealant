/**
 * RunExecDispatchRepo — the worker's side of `run_exec_dispatches`: the execution a run the worker
 * executes waits in, written with its run (`RunRepo.createRun` with a `dispatch`).
 *
 * A dispatch is claimed once, in the same transaction that moves its run from `queued` to
 * `running`, and the claim clears its payload: a command's arguments are kept only while nothing
 * has started, and a dispatch is never started twice. The claim's lease is renewed while the run
 * executes. When it lapses, the run's outcome is unknown (its worker may have run a command, in
 * part or in full), so the run is failed and the dispatch deleted, never claimed again. A
 * dispatch whose wake-up was lost stays unclaimed, and is woken again.
 *
 * Every time is the caller's (`now`), so a test's clock drives the leases.
 */
import { and, asc, eq, exists, inArray, isNotNull, isNull, lte, notInArray } from "drizzle-orm";
import { Context, Effect, Layer, Schema } from "effect";

import { SealantDB } from "../client.js";
import { runExecDispatches, runs, type Run, type RunExecDispatchTrace } from "../schema.js";

export interface ClaimRunExecDispatchInput {
  readonly runId: string;
  /** This claim: the worker and a token of its own, so a lapsed claim is told from its successor. */
  readonly claimedBy: string;
  /** The kinds this worker reads; a dispatch of another kind is left for a worker that does. */
  readonly kinds: readonly string[];
  readonly now: Date;
  readonly leaseDurationMs: number;
}

/**
 * What a claim found. `claimed`: the run is `running` under this claim, and `payload` is the only
 * copy of what it executes. `not-pending`: no unclaimed dispatch of a known kind (another worker
 * took it, it settled, or the run never had one): nothing to do. `run-not-queued`: the run left
 * `queued` without a worker (it was failed or cancelled), so its dispatch was dropped.
 */
export type RunExecDispatchClaim =
  | {
      readonly outcome: "claimed";
      readonly run: Run;
      readonly kind: string;
      readonly payload: unknown;
      readonly trace: RunExecDispatchTrace | null;
    }
  | { readonly outcome: "not-pending" }
  | { readonly outcome: "run-not-queued"; readonly run: Run };

export interface RenewRunExecDispatchLeaseInput {
  readonly runId: string;
  readonly claimedBy: string;
  readonly now: Date;
  readonly leaseDurationMs: number;
}

/** An unclaimed dispatch, for another wake-up. */
export interface UnclaimedRunExecDispatch {
  readonly runId: string;
  readonly trace: RunExecDispatchTrace | null;
}

/** A claim whose lease lapsed: its worker stopped renewing it. */
export interface LapsedRunExecDispatch {
  readonly runId: string;
  readonly claimedBy: string;
  readonly claimedAt: Date;
  readonly leaseExpiresAt: Date;
}

export interface SettleLapsedRunExecDispatchInput {
  readonly runId: string;
  readonly claimedBy: string;
  readonly now: Date;
  /** What the failed run says happened. */
  readonly errorMessage: string;
}

/**
 * `settled`: the run was failed and its dispatch deleted. `already-settled`: the run had settled
 * (its worker died after the run's last write), and only the dispatch was left. `not-lapsed`: the
 * dispatch changed meanwhile (renewed, finished, or claimed), and nothing changed.
 */
export type SettledRunExecDispatch =
  | { readonly outcome: "settled"; readonly run: Run }
  | { readonly outcome: "already-settled" }
  | { readonly outcome: "not-lapsed" };

const runExecDispatchRepoOperationSchema = Schema.Literals([
  "claim",
  "renewLease",
  "finish",
  "listUnclaimed",
  "listExpiredUnclaimed",
  "expireUnclaimed",
  "markWoken",
  "listLapsed",
  "settleLapsed",
]);

export class RunExecDispatchRepoError extends Schema.TaggedError<RunExecDispatchRepoError>()(
  "RunExecDispatchRepoError",
  {
    operation: runExecDispatchRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

type RunExecDispatchRepoOperation = typeof runExecDispatchRepoOperationSchema.Type;

const withRepoError =
  (operation: RunExecDispatchRepoOperation) =>
  <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, RunExecDispatchRepoError> =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new RunExecDispatchRepoError({
            operation,
            message: cause instanceof Error ? cause.message : `${operation} failed.`,
            cause,
          }),
      ),
    );

export interface RunExecDispatchRepoService {
  /** Claims the run's dispatch and starts its run, in one transaction (see the module). */
  readonly claim: (
    input: ClaimRunExecDispatchInput,
  ) => Effect.Effect<RunExecDispatchClaim, RunExecDispatchRepoError>;
  /** Renews this claim's lease; `false` when the claim is no longer the dispatch's. */
  readonly renewLease: (
    input: RenewRunExecDispatchLeaseInput,
  ) => Effect.Effect<boolean, RunExecDispatchRepoError>;
  /**
   * Deletes the dispatch under this claim once its run has settled; `false` when it did not (the
   * run is still unsettled, or the claim is not the dispatch's). A dispatch left behind keeps its
   * run in the reaper's sight: its lease lapses, and the reaper settles the run.
   */
  readonly finish: (input: {
    readonly runId: string;
    readonly claimedBy: string;
  }) => Effect.Effect<boolean, RunExecDispatchRepoError>;
  /** Unclaimed dispatches last woken before `wokenBefore`, oldest first. */
  readonly listUnclaimed: (input: {
    readonly wokenBefore: Date;
    readonly limit: number;
  }) => Effect.Effect<readonly UnclaimedRunExecDispatch[], RunExecDispatchRepoError>;
  /** Records that a wake-up was sent for an unclaimed dispatch. */
  readonly markWoken: (input: {
    readonly runId: string;
    readonly now: Date;
  }) => Effect.Effect<void, RunExecDispatchRepoError>;
  /**
   * Fails a run whose dispatch was never claimed and created at or before `createdBefore`, and
   * deletes the dispatch, in one transaction, only while it is still unclaimed: nothing ran.
   */
  readonly expireUnclaimed: (input: {
    readonly runId: string;
    readonly createdBefore: Date;
    readonly now: Date;
    readonly errorMessage: string;
  }) => Effect.Effect<SettledRunExecDispatch, RunExecDispatchRepoError>;
  /** Unclaimed dispatches created at or before `createdBefore`, oldest first. */
  readonly listExpiredUnclaimed: (input: {
    readonly createdBefore: Date;
    readonly limit: number;
  }) => Effect.Effect<readonly UnclaimedRunExecDispatch[], RunExecDispatchRepoError>;
  /** Claims whose lease lapsed at or before `now`, oldest lease first. */
  readonly listLapsed: (input: {
    readonly now: Date;
    readonly limit: number;
  }) => Effect.Effect<readonly LapsedRunExecDispatch[], RunExecDispatchRepoError>;
  /**
   * Fails the run of a lapsed claim and deletes its dispatch, in one transaction, only while the
   * claim is still that one and still lapsed: a renewal that won the race keeps its run.
   */
  readonly settleLapsed: (
    input: SettleLapsedRunExecDispatchInput,
  ) => Effect.Effect<SettledRunExecDispatch, RunExecDispatchRepoError>;
}

export class RunExecDispatchRepo extends Context.Service<
  RunExecDispatchRepo,
  RunExecDispatchRepoService
>()("@sealant/db/RunExecDispatchRepo") {}

const make: Effect.Effect<RunExecDispatchRepoService, never, SealantDB> = Effect.gen(function* () {
  const db = yield* SealantDB;

  const unsettledStatuses: Array<"queued" | "running"> = ["queued", "running"];
  const unsettled = inArray(runs.status, unsettledStatuses);

  /** Fails the run of a dispatch `drop` deleted, unless the run had settled already. */
  const failDropped = (dropped: boolean, runId: string, now: Date, errorMessage: string) =>
    Effect.gen(function* () {
      if (!dropped) return { outcome: "not-lapsed" } as const;
      // As `RunRepo.markRunFailed`: a run that settled keeps its outcome.
      const [failed] = yield* db
        .update(runs)
        .set({ status: "failed", errorMessage, finishedAt: now })
        .where(and(eq(runs.id, runId), unsettled))
        .returning();
      return failed === undefined
        ? ({ outcome: "already-settled" } as const)
        : ({ outcome: "settled", run: failed } as const);
    });

  return RunExecDispatchRepo.of({
    claim: (input) =>
      db
        .transaction(() =>
          Effect.gen(function* () {
            // SKIP LOCKED: a claim racing another for the same run finds nothing, never waits.
            const [dispatch] = yield* db
              .select()
              .from(runExecDispatches)
              .where(
                and(
                  eq(runExecDispatches.runId, input.runId),
                  isNull(runExecDispatches.claimedBy),
                  inArray(runExecDispatches.kind, [...input.kinds]),
                ),
              )
              .limit(1)
              .for("update", { skipLocked: true });
            if (dispatch === undefined) return { outcome: "not-pending" } as const;

            const [started] = yield* db
              .update(runs)
              .set({ status: "running", startedAt: input.now })
              .where(and(eq(runs.id, input.runId), eq(runs.status, "queued")))
              .returning();
            if (started === undefined) {
              yield* db.delete(runExecDispatches).where(eq(runExecDispatches.runId, input.runId));
              const [run] = yield* db.select().from(runs).where(eq(runs.id, input.runId)).limit(1);
              return run === undefined
                ? ({ outcome: "not-pending" } as const)
                : ({ outcome: "run-not-queued", run } as const);
            }

            yield* db
              .update(runExecDispatches)
              .set({
                claimedBy: input.claimedBy,
                claimedAt: input.now,
                leaseExpiresAt: new Date(input.now.getTime() + input.leaseDurationMs),
                payload: null,
              })
              .where(eq(runExecDispatches.runId, input.runId));
            return {
              outcome: "claimed",
              run: started,
              kind: dispatch.kind,
              payload: dispatch.payload,
              trace: dispatch.trace,
            } as const;
          }),
        )
        .pipe(withRepoError("claim")),

    renewLease: (input) =>
      db
        .update(runExecDispatches)
        .set({ leaseExpiresAt: new Date(input.now.getTime() + input.leaseDurationMs) })
        .where(
          and(
            eq(runExecDispatches.runId, input.runId),
            eq(runExecDispatches.claimedBy, input.claimedBy),
          ),
        )
        .returning({ runId: runExecDispatches.runId })
        .pipe(
          Effect.map((renewed) => renewed.length > 0),
          withRepoError("renewLease"),
        ),

    finish: (input) =>
      db
        .delete(runExecDispatches)
        .where(
          and(
            eq(runExecDispatches.runId, input.runId),
            eq(runExecDispatches.claimedBy, input.claimedBy),
            exists(
              db
                .select({ id: runs.id })
                .from(runs)
                .where(
                  and(
                    eq(runs.id, runExecDispatches.runId),
                    notInArray(runs.status, unsettledStatuses),
                  ),
                ),
            ),
          ),
        )
        .returning({ runId: runExecDispatches.runId })
        .pipe(
          Effect.map((deleted) => deleted.length > 0),
          withRepoError("finish"),
        ),

    listUnclaimed: (input) =>
      db
        .select({ runId: runExecDispatches.runId, trace: runExecDispatches.trace })
        .from(runExecDispatches)
        .where(
          and(
            isNull(runExecDispatches.claimedBy),
            lte(runExecDispatches.wokenAt, input.wokenBefore),
          ),
        )
        .orderBy(asc(runExecDispatches.wokenAt), asc(runExecDispatches.runId))
        .limit(input.limit)
        .pipe(withRepoError("listUnclaimed")),

    markWoken: (input) =>
      db
        .update(runExecDispatches)
        .set({ wokenAt: input.now })
        .where(and(eq(runExecDispatches.runId, input.runId), isNull(runExecDispatches.claimedBy)))
        .pipe(Effect.asVoid, withRepoError("markWoken")),

    listLapsed: (input) =>
      db
        .select({
          runId: runExecDispatches.runId,
          claimedBy: runExecDispatches.claimedBy,
          claimedAt: runExecDispatches.claimedAt,
          leaseExpiresAt: runExecDispatches.leaseExpiresAt,
        })
        .from(runExecDispatches)
        .where(
          and(
            isNotNull(runExecDispatches.claimedBy),
            lte(runExecDispatches.leaseExpiresAt, input.now),
          ),
        )
        .orderBy(asc(runExecDispatches.leaseExpiresAt), asc(runExecDispatches.runId))
        .limit(input.limit)
        .pipe(
          // The claim-shape check makes the three set together on every claimed row.
          Effect.map((rows) =>
            rows.flatMap((row) =>
              row.claimedBy === null || row.claimedAt === null || row.leaseExpiresAt === null
                ? []
                : [
                    {
                      runId: row.runId,
                      claimedBy: row.claimedBy,
                      claimedAt: row.claimedAt,
                      leaseExpiresAt: row.leaseExpiresAt,
                    },
                  ],
            ),
          ),
          withRepoError("listLapsed"),
        ),

    settleLapsed: (input) =>
      db
        .transaction(() =>
          Effect.gen(function* () {
            const dropped = yield* db
              .delete(runExecDispatches)
              .where(
                and(
                  eq(runExecDispatches.runId, input.runId),
                  eq(runExecDispatches.claimedBy, input.claimedBy),
                  lte(runExecDispatches.leaseExpiresAt, input.now),
                ),
              )
              .returning({ runId: runExecDispatches.runId });
            return yield* failDropped(
              dropped.length > 0,
              input.runId,
              input.now,
              input.errorMessage,
            );
          }),
        )
        .pipe(withRepoError("settleLapsed")),

    listExpiredUnclaimed: (input) =>
      db
        .select({ runId: runExecDispatches.runId, trace: runExecDispatches.trace })
        .from(runExecDispatches)
        .where(
          and(
            isNull(runExecDispatches.claimedBy),
            lte(runExecDispatches.createdAt, input.createdBefore),
          ),
        )
        .orderBy(asc(runExecDispatches.createdAt), asc(runExecDispatches.runId))
        .limit(input.limit)
        .pipe(withRepoError("listExpiredUnclaimed")),

    expireUnclaimed: (input) =>
      db
        .transaction(() =>
          Effect.gen(function* () {
            const dropped = yield* db
              .delete(runExecDispatches)
              .where(
                and(
                  eq(runExecDispatches.runId, input.runId),
                  isNull(runExecDispatches.claimedBy),
                  lte(runExecDispatches.createdAt, input.createdBefore),
                ),
              )
              .returning({ runId: runExecDispatches.runId });
            return yield* failDropped(
              dropped.length > 0,
              input.runId,
              input.now,
              input.errorMessage,
            );
          }),
        )
        .pipe(withRepoError("expireUnclaimed")),
  });
});

export const RunExecDispatchRepoLive: Layer.Layer<RunExecDispatchRepo, never, SealantDB> =
  Layer.effect(RunExecDispatchRepo, make);
