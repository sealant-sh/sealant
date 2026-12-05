import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import {
  workspaceCaptureDrains,
  workspaceRuntimeInstances,
  type WorkspaceCaptureDrain,
} from "../../../schema.js";
import {
  withRepoError,
  leaseExpiry,
  NO_DELETION,
  deletionColumns,
  markCurrentWriter,
  recoveryClaimColumns,
} from "../shared.js";
import { WorkspaceCaptureRecoveryRepo } from "./service.js";

export const make: Effect.Effect<WorkspaceCaptureRecoveryRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    return WorkspaceCaptureRecoveryRepo.of({
      admitRecovery: (input) =>
        withRepoError(
          "admitRecovery",
          db.transaction((tx) =>
            Effect.gen(function* () {
              const [current] = yield* tx
                .select({ ...deletionColumns, ...recoveryClaimColumns })
                .from(workspaceCaptureDrains)
                .where(eq(workspaceCaptureDrains.runId, input.runId))
                .for("update");
              if (current?.deletionState === "deleted") {
                return "deleted" as const;
              }
              if (
                current !== undefined &&
                (current.deletionState === "deleting-issued" ||
                  (current.deletionState === "deleting" && current.deletionLive))
              ) {
                return "deleting" as const;
              }
              // Admitted only under the live claim that keeps every other deleter off
              // (`authorizeDeletion`): what it starts, no one else removes until it ends.
              if (
                current === undefined ||
                !current.recoveryLive ||
                current.recoveryLeaseToken !== input.recoveryToken
              ) {
                return "unclaimed" as const;
              }
              if (current.deletionState === null) {
                return "admitted" as const;
              }
              // Its deleter's hold lapsed before it issued anything: voided, and its deleter
              // decides again.
              yield* tx
                .update(workspaceCaptureDrains)
                .set({
                  ...NO_DELETION,
                  evidenceVersion: sql`${workspaceCaptureDrains.evidenceVersion} + 1`,
                })
                .where(eq(workspaceCaptureDrains.runId, input.runId));
              return "admitted" as const;
            }),
          ),
        ),

      markRetained: (input) =>
        withRepoError(
          "markRetained",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* markCurrentWriter(tx);
              const detail = `not saved · retained · ${input.reason}`;
              const [row] = yield* tx
                .insert(workspaceCaptureDrains)
                .values({
                  runId: input.runId,
                  retainedAt: sql`now()`,
                  retainedReason: input.reason,
                  nextRecoveryAt: sql`now()`,
                  state: "kept",
                  detail,
                  observedAt: sql`now()`,
                })
                .onConflictDoUpdate({
                  target: workspaceCaptureDrains.runId,
                  set: {
                    // The first instant stands; recovery is due at once unless already scheduled.
                    retainedAt: sql`coalesce(${workspaceCaptureDrains.retainedAt}, now())`,
                    retainedReason: input.reason,
                    nextRecoveryAt: sql`coalesce(${workspaceCaptureDrains.nextRecoveryAt}, now())`,
                    state: "kept",
                    detail,
                    observedAt: sql`now()`,
                  },
                })
                .returning({ runId: workspaceCaptureDrains.runId });
              if (row === undefined) {
                return yield* Effect.fail(
                  new Error(`Recording the retention of run ${input.runId} wrote no row.`),
                );
              }
            }),
          ),
        ),

      listRetainedDue: (input) =>
        withRepoError(
          "listRetainedDue",
          db
            .select({ drain: workspaceCaptureDrains })
            .from(workspaceCaptureDrains)
            .leftJoin(
              workspaceRuntimeInstances,
              eq(workspaceRuntimeInstances.runId, workspaceCaptureDrains.runId),
            )
            .where(
              and(
                isNotNull(workspaceCaptureDrains.retainedAt),
                or(
                  isNull(workspaceCaptureDrains.nextRecoveryAt),
                  lte(workspaceCaptureDrains.nextRecoveryAt, sql`now()`),
                ),
                or(
                  isNull(workspaceCaptureDrains.recoveryLeaseUntil),
                  lte(workspaceCaptureDrains.recoveryLeaseUntil, sql`now()`),
                ),
                ...(input.runIds === undefined
                  ? []
                  : [inArray(workspaceCaptureDrains.runId, [...input.runIds])]),
              ),
            )
            // The runtime that ends soonest first, whatever its backoff said (review 9 #8).
            .orderBy(
              sql`${workspaceRuntimeInstances.runtimeDeadlineAt} ASC NULLS LAST`,
              asc(workspaceCaptureDrains.nextRecoveryAt),
            )
            .limit(Math.max(1, Math.round(input.limit)))
            .pipe(
              Effect.map((rows: readonly { readonly drain: WorkspaceCaptureDrain }[]) =>
                rows.map((row) => row.drain),
              ),
            ),
        ),

      claimRecovery: (input) =>
        withRepoError(
          "claimRecovery",
          Effect.gen(function* () {
            const [row] = yield* db
              .update(workspaceCaptureDrains)
              .set({
                recoveryLeaseToken: input.token,
                recoveryLeaseUntil: leaseExpiry(input.leaseMs),
                // Not due to anyone before the claim ends: a worker from before claims lists what
                // is due and would start a second attempt beside this one (decision 32). The
                // attempt schedules what follows it (`recordRecoveryAttempt`).
                nextRecoveryAt: sql`greatest(coalesce(${workspaceCaptureDrains.nextRecoveryAt}, now()), ${leaseExpiry(input.leaseMs)})`,
              })
              .where(
                and(
                  eq(workspaceCaptureDrains.runId, input.runId),
                  isNotNull(workspaceCaptureDrains.retainedAt),
                  or(
                    isNull(workspaceCaptureDrains.recoveryLeaseUntil),
                    lte(workspaceCaptureDrains.recoveryLeaseUntil, sql`now()`),
                    eq(workspaceCaptureDrains.recoveryLeaseToken, input.token),
                  ),
                ),
              )
              .returning({ runId: workspaceCaptureDrains.runId });
            return row !== undefined;
          }),
        ),

      releaseRecovery: (input) =>
        withRepoError(
          "releaseRecovery",
          db
            .update(workspaceCaptureDrains)
            .set({
              recoveryLeaseToken: null,
              recoveryLeaseUntil: null,
              // Still the claim's end (the attempt scheduled nothing after it): due again now,
              // as it was when claimed.
              nextRecoveryAt: sql`CASE WHEN ${workspaceCaptureDrains.nextRecoveryAt} = ${workspaceCaptureDrains.recoveryLeaseUntil} THEN now() ELSE ${workspaceCaptureDrains.nextRecoveryAt} END`,
            })
            .where(
              and(
                eq(workspaceCaptureDrains.runId, input.runId),
                eq(workspaceCaptureDrains.recoveryLeaseToken, input.token),
              ),
            )
            .pipe(Effect.asVoid),
        ),

      recordRecoveryAttempt: (input) =>
        withRepoError(
          "recordRecoveryAttempt",
          db.transaction((tx) =>
            Effect.gen(function* () {
              // Written by the attempt that holds the claim, scheduling what follows it.
              yield* markCurrentWriter(tx);
              yield* tx
                .update(workspaceCaptureDrains)
                .set({
                  recoveryAttempts: sql`${workspaceCaptureDrains.recoveryAttempts} + 1`,
                  lastRecoveryError: input.error,
                  nextRecoveryAt: input.nextRecoveryAt,
                })
                .where(
                  and(
                    eq(workspaceCaptureDrains.runId, input.runId),
                    isNotNull(workspaceCaptureDrains.retainedAt),
                  ),
                );
            }),
          ),
        ),

      requestRecovery: (runId) =>
        withRepoError(
          "requestRecovery",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* markCurrentWriter(tx);
              const [row] = yield* tx
                .update(workspaceCaptureDrains)
                .set({
                  nextRecoveryAt: sql`greatest(now(), ${workspaceCaptureDrains.recoveryLeaseUntil})`,
                })
                .where(
                  and(
                    eq(workspaceCaptureDrains.runId, runId),
                    isNotNull(workspaceCaptureDrains.retainedAt),
                  ),
                )
                .returning();
              return row;
            }),
          ),
        ),
    });
  });

export const layer: Layer.Layer<WorkspaceCaptureRecoveryRepo, never, SealantDB> = Layer.effect(
  WorkspaceCaptureRecoveryRepo,
  make,
);
