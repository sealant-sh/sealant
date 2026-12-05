import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { drainLabelsKeptOverProgress } from "../../../capture-evidence-order.js";
import { SealantDB } from "../../../client/service.js";
import {
  workspaceCaptureDrains,
  type NewWorkspaceCaptureDrain,
  type WorkspaceCaptureDrain,
  type WorkspaceCaptureDrainState,
} from "../../../schema.js";
import { withRepoError, leaseExpiry, markCurrentWriter, progressColumns } from "../shared.js";
import { WorkspaceCaptureDrainRepo } from "./service.js";

export const make: Effect.Effect<WorkspaceCaptureDrainRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    return WorkspaceCaptureDrainRepo.of({
      claimLease: (input) =>
        withRepoError(
          "claimLease",
          Effect.gen(function* () {
            const [row] = yield* db
              .insert(workspaceCaptureDrains)
              .values({
                runId: input.runId,
                leaseOwner: input.owner,
                leaseExpiresAt: leaseExpiry(input.leaseMs),
              })
              .onConflictDoUpdate({
                target: workspaceCaptureDrains.runId,
                set: { leaseOwner: input.owner, leaseExpiresAt: leaseExpiry(input.leaseMs) },
                // Free, expired (its worker died), or already ours; a live lease of another
                // owner updates nothing and the insert returns no row.
                setWhere: sql`(${or(
                  isNull(workspaceCaptureDrains.leaseOwner),
                  isNull(workspaceCaptureDrains.leaseExpiresAt),
                  lte(workspaceCaptureDrains.leaseExpiresAt, sql`now()`),
                  eq(workspaceCaptureDrains.leaseOwner, input.owner),
                )})`,
              })
              .returning();
            return row;
          }),
        ),

      recordProgress: (input) =>
        withRepoError(
          "recordProgress",
          Effect.gen(function* () {
            // A drain that still holds the run after another path removed its executor (the
            // owner's discard, which takes no claim, or a removal that found it gone) does not
            // relabel it: a terminal label stays as that path left it (SLNT-978).
            const held = inArray(workspaceCaptureDrains.state, [...drainLabelsKeptOverProgress]);
            const { state, detail } = input.progress;
            const [row] = yield* db
              .update(workspaceCaptureDrains)
              .set({
                ...progressColumns(input.progress),
                ...(state === undefined
                  ? {}
                  : {
                      state: sql<WorkspaceCaptureDrainState>`case when ${held} then ${workspaceCaptureDrains.state} else ${state} end`,
                    }),
                ...(detail === undefined
                  ? {}
                  : {
                      detail: sql<
                        string | null
                      >`case when ${held} then ${workspaceCaptureDrains.detail} else ${detail} end`,
                    }),
                leaseExpiresAt: leaseExpiry(input.leaseMs),
              })
              .where(
                and(
                  eq(workspaceCaptureDrains.runId, input.runId),
                  eq(workspaceCaptureDrains.leaseOwner, input.owner),
                ),
              )
              .returning();
            return row;
          }),
        ),

      releaseLease: (input) =>
        withRepoError(
          "releaseLease",
          db
            .update(workspaceCaptureDrains)
            .set({ leaseOwner: null, leaseExpiresAt: null })
            .where(
              and(
                eq(workspaceCaptureDrains.runId, input.runId),
                eq(workspaceCaptureDrains.leaseOwner, input.owner),
              ),
            )
            .pipe(Effect.asVoid),
        ),

      getByRunId: (runId) =>
        withRepoError(
          "getByRunId",
          Effect.gen(function* () {
            const [row] = yield* db
              .select()
              .from(workspaceCaptureDrains)
              .where(eq(workspaceCaptureDrains.runId, runId))
              .limit(1);
            return row;
          }),
        ),

      listByRunIds: (runIds) =>
        withRepoError(
          "listByRunIds",
          Effect.gen(function* () {
            if (runIds.length === 0) {
              return new Map<string, WorkspaceCaptureDrain>();
            }
            const rows = yield* db
              .select()
              .from(workspaceCaptureDrains)
              .where(inArray(workspaceCaptureDrains.runId, [...runIds]));
            return new Map(rows.map((row: WorkspaceCaptureDrain) => [row.runId, row] as const));
          }),
        ),

      attestCompletion: (input) =>
        withRepoError(
          "attestCompletion",
          Effect.gen(function* () {
            const columns = {
              completionExecutorId: input.executorId,
              completionEpoch: input.epoch,
              completionCaptureN: input.captureN,
              completionAttestedAt: new Date(),
              completionAttestedBy: input.attestedBy,
              completionLaunchId: input.launchId ?? null,
              completionSealedAt: input.sealedAt ?? null,
              completionOrigin: input.origin ?? null,
            };
            const t = workspaceCaptureDrains;
            const [written] = yield* db
              .insert(workspaceCaptureDrains)
              .values({ runId: input.runId, ...columns } satisfies NewWorkspaceCaptureDrain)
              .onConflictDoUpdate({
                target: workspaceCaptureDrains.runId,
                set: {
                  ...columns,
                  evidenceVersion: sql`${workspaceCaptureDrains.evidenceVersion} + 1`,
                },
                // The same seal attested again (a caller retrying after a lost reply) is not new
                // evidence: it changes nothing, so a removal authorized on it stays current.
                setWhere: sql`${t.completionExecutorId} is distinct from ${columns.completionExecutorId}
                  or ${t.completionEpoch} is distinct from ${columns.completionEpoch}
                  or ${t.completionCaptureN} is distinct from ${columns.completionCaptureN}
                  or ${t.completionAttestedBy} is distinct from ${columns.completionAttestedBy}
                  or ${t.completionLaunchId} is distinct from ${columns.completionLaunchId}
                  or ${t.completionOrigin} is distinct from ${columns.completionOrigin === null ? null : JSON.stringify(columns.completionOrigin)}::jsonb`,
              })
              .returning();
            const row =
              written ??
              (yield* db
                .select()
                .from(workspaceCaptureDrains)
                .where(eq(workspaceCaptureDrains.runId, input.runId)))[0];
            if (row === undefined) {
              return yield* Effect.fail(
                new Error(
                  `Recording the completion attestation of run ${input.runId} wrote no row.`,
                ),
              );
            }
            return row;
          }),
        ),

      storeCaptureToken: (input) =>
        withRepoError(
          "storeCaptureToken",
          db
            .insert(workspaceCaptureDrains)
            .values({
              runId: input.runId,
              captureTokenSealed: input.sealed,
            } satisfies NewWorkspaceCaptureDrain)
            .onConflictDoUpdate({
              target: workspaceCaptureDrains.runId,
              set: { captureTokenSealed: input.sealed },
            })
            .pipe(Effect.asVoid),
        ),

      requestDiscard: (input) =>
        withRepoError(
          "requestDiscard",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* markCurrentWriter(tx);
              const [row] = yield* tx
                .insert(workspaceCaptureDrains)
                .values({
                  runId: input.runId,
                  discardRequestedAt: sql`now()`,
                  discardRequestedBy: input.requestedBy,
                })
                .onConflictDoUpdate({
                  target: workspaceCaptureDrains.runId,
                  set: {
                    discardRequestedAt: sql`coalesce(${workspaceCaptureDrains.discardRequestedAt}, now())`,
                    discardRequestedBy: sql`coalesce(${workspaceCaptureDrains.discardRequestedBy}, ${input.requestedBy})`,
                  },
                })
                .returning();
              if (row === undefined)
                return yield* Effect.fail(
                  new Error(`Recording the discard of run ${input.runId} wrote no row.`),
                );
              return row;
            }),
          ),
        ),

      recordSchedule: (input) =>
        withRepoError(
          "recordSchedule",
          Effect.gen(function* () {
            const columns = {
              preservationStartsAt: input.schedule.preservationStartsAt,
              ...(input.schedule.uploadBytesPerSecond === undefined
                ? {}
                : { uploadBytesPerSecond: input.schedule.uploadBytesPerSecond }),
              ...(input.schedule.uploadSampleBytes === undefined
                ? {}
                : { uploadSampleBytes: input.schedule.uploadSampleBytes }),
              ...(input.schedule.uploadSampledAt === undefined
                ? {}
                : { uploadSampledAt: input.schedule.uploadSampledAt }),
              ...(input.schedule.uploadSamplePendingBytes === undefined
                ? {}
                : { uploadSamplePendingBytes: input.schedule.uploadSamplePendingBytes }),
            };
            const [row] = yield* db
              .insert(workspaceCaptureDrains)
              .values({ runId: input.runId, ...columns } satisfies NewWorkspaceCaptureDrain)
              .onConflictDoUpdate({ target: workspaceCaptureDrains.runId, set: columns })
              .returning();
            if (row === undefined) {
              return yield* Effect.fail(
                new Error(
                  `Recording the preservation schedule of run ${input.runId} wrote no row.`,
                ),
              );
            }
            return row;
          }),
        ),
    });
  });

export const layer: Layer.Layer<WorkspaceCaptureDrainRepo, never, SealantDB> = Layer.effect(
  WorkspaceCaptureDrainRepo,
  make,
);
