import { and, asc, eq, exists, inArray, isNotNull, isNull, lte, notInArray } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import { runExecDispatches, runs } from "../../schema.js";
import {
  RunExecDispatchRepo,
  RunExecDispatchRepoError,
  runExecDispatchRepoOperationSchema,
  type RunExecDispatchRepoService,
} from "./service.js";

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

export const layer: Layer.Layer<RunExecDispatchRepo, never, SealantDB> = Layer.effect(
  RunExecDispatchRepo,
  make,
);
