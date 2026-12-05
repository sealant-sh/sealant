import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { workspaceCaptureDrains, workspaceRuntimeInstances } from "../../../schema.js";
import {
  WorkspaceRuntimeInstanceRepoInvariantError,
  parseInstance,
  withWorkspaceRuntimeInstanceRepoError,
  LAUNCH_RETAINED_ERROR_CODE,
} from "../shared.js";
import { WorkspaceRuntimeRemainsRepo } from "./service.js";

export const make: Effect.Effect<WorkspaceRuntimeRemainsRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    return WorkspaceRuntimeRemainsRepo.of({
      listPreservationCandidates: () =>
        withWorkspaceRuntimeInstanceRepoError(
          "listPreservationCandidates",
          db
            .select()
            .from(workspaceRuntimeInstances)
            .where(
              and(
                isNotNull(workspaceRuntimeInstances.runtimeDeadlineAt),
                isNotNull(workspaceRuntimeInstances.resourceId),
                or(
                  eq(workspaceRuntimeInstances.status, "ready"),
                  eq(workspaceRuntimeInstances.status, "pending"),
                  and(
                    eq(workspaceRuntimeInstances.status, "failed"),
                    gt(workspaceRuntimeInstances.runtimeDeadlineAt, sql`now()`),
                  ),
                ),
              ),
            )
            .orderBy(desc(workspaceRuntimeInstances.updatedAt))
            .pipe(Effect.flatMap((rows) => Effect.forEach(rows, parseInstance))),
        ),

      listUnsettledCaptureExecutors: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "listUnsettledCaptureExecutors",
          Effect.gen(function* () {
            const rows = yield* db
              .select({ instance: workspaceRuntimeInstances })
              .from(workspaceRuntimeInstances)
              .leftJoin(
                workspaceCaptureDrains,
                eq(workspaceCaptureDrains.runId, workspaceRuntimeInstances.runId),
              )
              .where(
                and(
                  isNotNull(workspaceRuntimeInstances.resourceId),
                  isNotNull(workspaceRuntimeInstances.adapter),
                  inArray(workspaceRuntimeInstances.status, ["failed", "stopped"]),
                  or(
                    isNull(workspaceRuntimeInstances.errorCode),
                    ne(workspaceRuntimeInstances.errorCode, LAUNCH_RETAINED_ERROR_CODE),
                  ),
                  or(
                    isNull(workspaceRuntimeInstances.sourceKind),
                    eq(workspaceRuntimeInstances.sourceKind, "capture"),
                  ),
                  isNull(workspaceCaptureDrains.retainedAt),
                  or(
                    isNull(workspaceCaptureDrains.state),
                    sql`${workspaceCaptureDrains.state} not in ('stopped', 'discarded', 'gone')`,
                  ),
                  ...(input.resourceIds === undefined
                    ? []
                    : [inArray(workspaceRuntimeInstances.resourceId, [...input.resourceIds])]),
                ),
              )
              .orderBy(workspaceRuntimeInstances.updatedAt)
              .limit(Math.max(1, Math.round(input.limit)));
            return yield* Effect.forEach(rows, (row) => parseInstance(row.instance));
          }),
        ),

      listStoppedWithRemains: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "listStoppedWithRemains",
          Effect.gen(function* () {
            if (input.adapters.length === 0) {
              return [];
            }
            const rows = yield* db
              .select({ instance: workspaceRuntimeInstances })
              .from(workspaceRuntimeInstances)
              .leftJoin(
                workspaceCaptureDrains,
                eq(workspaceCaptureDrains.runId, workspaceRuntimeInstances.runId),
              )
              .where(
                and(
                  eq(workspaceRuntimeInstances.status, "stopped"),
                  isNull(workspaceRuntimeInstances.removedAt),
                  isNotNull(workspaceRuntimeInstances.resourceId),
                  inArray(workspaceRuntimeInstances.adapter, [...input.adapters]),
                  lte(
                    workspaceRuntimeInstances.finishedAt,
                    sql`now() - (${Math.max(0, Math.round(input.olderThanMs))} * interval '1 millisecond')`,
                  ),
                  // Its disk is recovery's while it is retained.
                  isNull(workspaceCaptureDrains.retainedAt),
                  // What lets its remains go. A run whose source is not capture: the record
                  // `stopped`. A capture-sourced run, or one whose source is unknown (fail
                  // closed): only a removal the ledger recorded final (`deleted`), or the
                  // owner's discard. Anything else — a removal authorized and voided before it
                  // was issued (the record `stopped`, the ledger holding nothing), one held, one
                  // issued with its outcome unknown — is the ledger's and the preservation
                  // policy's to settle (`settleUnsettledExecutors`), never pre-empted here.
                  or(
                    and(
                      isNotNull(workspaceRuntimeInstances.sourceKind),
                      ne(workspaceRuntimeInstances.sourceKind, "capture"),
                    ),
                    eq(workspaceCaptureDrains.deletionState, "deleted"),
                    isNotNull(workspaceCaptureDrains.discardRequestedAt),
                  ),
                ),
              )
              .orderBy(workspaceRuntimeInstances.finishedAt)
              .limit(Math.max(1, Math.round(input.limit)));
            return yield* Effect.forEach(rows, (row) => parseInstance(row.instance));
          }),
        ),

      recordHostVmDisk: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "recordHostVmDisk",
          Effect.gen(function* () {
            const updated = yield* db
              .update(workspaceRuntimeInstances)
              .set({
                hostVmDataDiskPath: input.dataDiskPath,
                hostVmBaseImageDigest: input.baseImageDigest,
                ...(input.runnerEgress === undefined
                  ? {}
                  : { hostVmRunnerEgress: input.runnerEgress }),
              })
              .where(eq(workspaceRuntimeInstances.runId, input.runId))
              .returning({ runId: workspaceRuntimeInstances.runId });
            if (updated.length === 0) {
              return yield* new WorkspaceRuntimeInstanceRepoInvariantError({
                operation: "recordHostVmDisk",
                message: `No runtime instance exists for run ${input.runId}.`,
              });
            }
          }),
        ),

      listHostVmBaseImages: () =>
        withWorkspaceRuntimeInstanceRepoError(
          "listHostVmBaseImages",
          Effect.gen(function* () {
            const rows = yield* db
              .select({
                runId: workspaceRuntimeInstances.runId,
                dataDiskPath: workspaceRuntimeInstances.hostVmDataDiskPath,
                baseImageDigest: workspaceRuntimeInstances.hostVmBaseImageDigest,
                removedAt: workspaceRuntimeInstances.removedAt,
              })
              .from(workspaceRuntimeInstances)
              .where(isNotNull(workspaceRuntimeInstances.hostVmBaseImageDigest));
            return rows.flatMap((row) =>
              row.baseImageDigest === null || row.dataDiskPath === null
                ? []
                : [
                    {
                      runId: row.runId,
                      dataDiskPath: row.dataDiskPath,
                      baseImageDigest: row.baseImageDigest,
                      removed: row.removedAt !== null,
                    },
                  ],
            );
          }),
        ),
    });
  });

export const layer: Layer.Layer<WorkspaceRuntimeRemainsRepo, never, SealantDB> = Layer.effect(
  WorkspaceRuntimeRemainsRepo,
  make,
);
