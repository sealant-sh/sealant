import { workspacePublicationSchema, nativeImageScopeSchema } from "@sealant/validators";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";

import { SealantDB } from "../../../client/service.js";
import { workspaceRuntimeInstances } from "../../../schema.js";
import {
  LAUNCH_OWNERSHIP_LOST_MESSAGE,
  WorkspaceRuntimeInstanceRepoInvariantError,
  parseInstance,
  withWorkspaceRuntimeInstanceRepoError,
  RUNTIME_EXITED_ERROR_CODE,
} from "../shared.js";
import { WorkspaceRuntimeInstanceRepo } from "./service.js";

export const make: Effect.Effect<WorkspaceRuntimeInstanceRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    return WorkspaceRuntimeInstanceRepo.of({
      upsertRuntimeInstance: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "upsertRuntimeInstance",
          Effect.gen(function* () {
            const publication =
              input.publication === undefined
                ? undefined
                : yield* Schema.decodeUnknownEffect(workspacePublicationSchema)(input.publication);
            const imageScope =
              input.imageScope === undefined
                ? undefined
                : yield* Schema.decodeUnknownEffect(nativeImageScopeSchema)(input.imageScope);
            const mutableColumns = {
              status: input.status,
              ...(publication === undefined
                ? {}
                : { publication, publicationId: publication.publicationId }),
              ...(imageScope === undefined ? {} : { imageScope }),
              ...(input.adapter === undefined ? {} : { adapter: input.adapter }),
              ...(input.resourceId === undefined ? {} : { resourceId: input.resourceId }),
              ...(input.reference === undefined ? {} : { reference: input.reference }),
              ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
              ...(input.controlScope === undefined ? {} : { controlScope: input.controlScope }),
              ...(input.launchTrace === undefined
                ? {}
                : {
                    launchTraceparent: input.launchTrace.traceparent,
                    launchTracestate: input.launchTrace.tracestate ?? null,
                  }),
              ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
              ...(input.errorMessage === undefined ? {} : { errorMessage: input.errorMessage }),
              ...(input.launchCredentialInjections === undefined
                ? {}
                : { launchCredentialInjections: [...input.launchCredentialInjections] }),
              ...(input.launchedAt === undefined ? {} : { launchedAt: input.launchedAt }),
              ...(input.finishedAt === undefined ? {} : { finishedAt: input.finishedAt }),
              ...(input.runtimeDeadlineAt === undefined
                ? {}
                : { runtimeDeadlineAt: input.runtimeDeadlineAt }),
              ...(input.sourceKind === undefined ? {} : { sourceKind: input.sourceKind }),
              ...(input.launchOwner === undefined && input.fenceLaunchOwner === undefined
                ? {}
                : {
                    launchOwner: input.launchOwner ?? input.fenceLaunchOwner,
                    launchLeaseExpiresAt: sql`now() + (${Math.max(
                      0,
                      Math.round(input.launchLeaseMs ?? 0),
                    )} * interval '1 millisecond')`,
                  }),
              ...(input.releaseLaunch === true
                ? { launchOwner: null, launchLeaseExpiresAt: null }
                : {}),
              ...(input.daemonImage === undefined ? {} : { daemonImage: input.daemonImage }),
              ...(input.daemonRecoveryBoot === undefined
                ? {}
                : { daemonRecoveryBoot: input.daemonRecoveryBoot }),
            };

            // A late "failed" upsert from a superseded/stale worker (a redelivery or reaper
            // interleaving after a newer launch already went "ready") must NOT clobber a live
            // "ready" instance — guard the conflict update so a "failed" write is skipped when ready.
            const binding = and(
              ...(input.publication === undefined
                ? []
                : [
                    or(
                      isNull(workspaceRuntimeInstances.publication),
                      sql`${workspaceRuntimeInstances.publication} = ${JSON.stringify(input.publication)}::jsonb`,
                    ),
                  ]),
              ...(input.imageScope === undefined
                ? []
                : [
                    or(
                      isNull(workspaceRuntimeInstances.imageScope),
                      sql`${workspaceRuntimeInstances.imageScope} = ${JSON.stringify(input.imageScope)}::jsonb`,
                    ),
                  ]),
            );
            const guardAgainstReady = input.status === "failed";
            // A launch write fenced on its owner lands only while the launch is still theirs.
            const fence =
              input.fenceLaunchOwner === undefined
                ? undefined
                : and(
                    eq(workspaceRuntimeInstances.status, "pending"),
                    eq(workspaceRuntimeInstances.launchOwner, input.fenceLaunchOwner),
                  );

            if (fence !== undefined) {
              const [fenced] = yield* db
                .update(workspaceRuntimeInstances)
                .set(mutableColumns)
                .where(and(eq(workspaceRuntimeInstances.runId, input.runId), fence, binding))
                .returning();
              if (fenced !== undefined) {
                return yield* parseInstance(fenced);
              }
              return yield* new WorkspaceRuntimeInstanceRepoInvariantError({
                operation: "upsertRuntimeInstance",
                message: LAUNCH_OWNERSHIP_LOST_MESSAGE,
              });
            }

            const [runtimeInstance] = yield* db
              .insert(workspaceRuntimeInstances)
              .values({
                runId: input.runId,
                ...mutableColumns,
              })
              .onConflictDoUpdate({
                target: workspaceRuntimeInstances.runId,
                set: mutableColumns,
                setWhere:
                  and(
                    binding,
                    guardAgainstReady ? ne(workspaceRuntimeInstances.status, "ready") : undefined,
                  ) ?? sql`true`,
              })
              .returning();

            if (runtimeInstance !== undefined) {
              return yield* parseInstance(runtimeInstance);
            }

            // No row returned: with the ready-guard this means the conflict update was skipped because
            // the existing instance is already "ready" — that row won, so return it instead of erroring.
            if (guardAgainstReady) {
              const [existing] = yield* db
                .select()
                .from(workspaceRuntimeInstances)
                .where(and(eq(workspaceRuntimeInstances.runId, input.runId), binding));
              if (
                existing !== undefined &&
                (input.publication === undefined ||
                  existing.publicationId === input.publication.publicationId)
              ) {
                return yield* parseInstance(existing);
              }
            }

            return yield* new WorkspaceRuntimeInstanceRepoInvariantError({
              operation: "upsertRuntimeInstance",
              message: `Failed to upsert runtime instance for run ${input.runId}.`,
            });
          }),
        ),

      markExited: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "markExited",
          Effect.gen(function* () {
            const [updated] = yield* db
              .update(workspaceRuntimeInstances)
              .set({
                status: "failed",
                errorCode: RUNTIME_EXITED_ERROR_CODE,
                errorMessage: input.errorMessage,
                finishedAt: input.finishedAt ?? new Date(),
              })
              .where(
                and(
                  eq(workspaceRuntimeInstances.runId, input.runId),
                  eq(workspaceRuntimeInstances.status, "ready"),
                  eq(workspaceRuntimeInstances.resourceId, input.resourceId),
                  // A stop under way owns the exit: it settles the row `stopped`.
                  isNull(workspaceRuntimeInstances.stopReason),
                ),
              )
              .returning();

            return updated === undefined ? undefined : yield* parseInstance(updated);
          }),
        ),

      markStopRequested: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "markStopRequested",
          db
            .update(workspaceRuntimeInstances)
            .set({ stopReason: input.stopReason })
            .where(
              and(
                eq(workspaceRuntimeInstances.runId, input.runId),
                ne(workspaceRuntimeInstances.status, "stopped"),
                isNull(workspaceRuntimeInstances.stopReason),
              ),
            )
            .pipe(Effect.asVoid),
        ),

      markStopped: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "markStopped",
          Effect.gen(function* () {
            const [updated] = yield* db
              .update(workspaceRuntimeInstances)
              .set({
                status: "stopped",
                stopReason: input.stopReason,
                finishedAt: input.finishedAt ?? new Date(),
              })
              .where(
                and(
                  eq(workspaceRuntimeInstances.runId, input.runId),
                  ne(workspaceRuntimeInstances.status, "stopped"),
                ),
              )
              .returning();

            if (updated !== undefined) {
              return yield* parseInstance(updated);
            }

            // No row updated: either the instance is already stopped (idempotent success — the
            // first stop's reason stands) or it never existed (invariant).
            const [existing] = yield* db
              .select()
              .from(workspaceRuntimeInstances)
              .where(eq(workspaceRuntimeInstances.runId, input.runId))
              .limit(1);

            if (existing !== undefined) {
              return yield* parseInstance(existing);
            }

            return yield* new WorkspaceRuntimeInstanceRepoInvariantError({
              operation: "markStopped",
              message: `No runtime instance exists for run ${input.runId}.`,
            });
          }),
        ),

      markRemoved: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "markRemoved",
          db
            .update(workspaceRuntimeInstances)
            .set({ removedAt: new Date() })
            .where(
              and(
                eq(workspaceRuntimeInstances.runId, input.runId),
                eq(workspaceRuntimeInstances.resourceId, input.resourceId),
                isNull(workspaceRuntimeInstances.removedAt),
              ),
            )
            .pipe(Effect.asVoid),
        ),

      getRuntimeInstanceByRunId: (runId) =>
        withWorkspaceRuntimeInstanceRepoError(
          "getRuntimeInstanceByRunId",
          Effect.gen(function* () {
            const [runtimeInstance] = yield* db
              .select()
              .from(workspaceRuntimeInstances)
              .where(eq(workspaceRuntimeInstances.runId, runId))
              .limit(1);

            return runtimeInstance === undefined
              ? undefined
              : yield* parseInstance(runtimeInstance);
          }),
        ),

      listRuntimeInstancesByRunIds: (runIds) =>
        withWorkspaceRuntimeInstanceRepoError(
          "listRuntimeInstancesByRunIds",
          Effect.gen(function* () {
            if (runIds.length === 0) {
              return new Map();
            }

            const rows = yield* db
              .select()
              .from(workspaceRuntimeInstances)
              .where(inArray(workspaceRuntimeInstances.runId, [...runIds]))
              .orderBy(desc(workspaceRuntimeInstances.updatedAt));

            return new Map(
              (yield* Effect.forEach(rows, parseInstance)).map((row) => [row.runId, row] as const),
            );
          }),
        ),

      listRunningInstances: () =>
        withWorkspaceRuntimeInstanceRepoError(
          "listRunningInstances",
          db
            .select()
            .from(workspaceRuntimeInstances)
            // "ready" = control channel accepting. The launch path no longer emits "running", so
            // keying on "ready" finds the instances that are actually reachable (e.g. for telemetry).
            .where(eq(workspaceRuntimeInstances.status, "ready"))
            .orderBy(desc(workspaceRuntimeInstances.updatedAt))
            .pipe(Effect.flatMap((rows) => Effect.forEach(rows, parseInstance))),
        ),

      markCaptureClaimed: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "markCaptureClaimed",
          db
            .update(workspaceRuntimeInstances)
            .set({ captureClaimedAt: new Date() })
            .where(
              and(
                eq(workspaceRuntimeInstances.runId, input.runId),
                isNull(workspaceRuntimeInstances.captureClaimedAt),
              ),
            )
            .pipe(Effect.asVoid),
        ),
    });
  });

export const layer: Layer.Layer<WorkspaceRuntimeInstanceRepo, never, SealantDB> = Layer.effect(
  WorkspaceRuntimeInstanceRepo,
  make,
);
