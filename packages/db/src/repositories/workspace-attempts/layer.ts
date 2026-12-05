import { and, desc, eq, inArray } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer } from "effect";
import type { SqlError } from "effect/sql/SqlError";

import { SealantDB } from "../../client/service.js";
import {
  workspaceAttempts,
  workspaceAttemptSnapshots,
  type NewWorkspaceAttempt,
  type NewWorkspaceAttemptSnapshot,
  type WorkspaceAttempt,
  type WorkspaceAttemptStatus,
} from "../../schema.js";
import {
  WorkspaceAttemptRepo,
  type WorkspaceAttemptRepoError,
  WorkspaceAttemptRepoInvariantError,
  workspaceAttemptRepoOperationSchema,
  type WorkspaceAttemptRepoService,
  WorkspaceAttemptRepoUnexpectedError,
  WorkspaceControlScopeTakenError,
} from "./service.js";

type WorkspaceAttemptRepoOperation = typeof workspaceAttemptRepoOperationSchema.Type;

const mapWorkspaceAttemptRepoError = (
  operation: WorkspaceAttemptRepoOperation,
  cause: unknown,
): WorkspaceAttemptRepoError => {
  if (
    cause instanceof WorkspaceAttemptRepoInvariantError ||
    cause instanceof WorkspaceAttemptRepoUnexpectedError ||
    cause instanceof WorkspaceControlScopeTakenError
  ) {
    return cause;
  }

  return new WorkspaceAttemptRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

const withWorkspaceAttemptRepoError = <A, E>(
  operation: WorkspaceAttemptRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, WorkspaceAttemptRepoError> => {
  return effect.pipe(Effect.mapError((cause) => mapWorkspaceAttemptRepoError(operation, cause)));
};

export const make: Effect.Effect<WorkspaceAttemptRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    const finalizeAttempt = (
      id: string,
      status: WorkspaceAttemptStatus,
      finishedAt: Date,
      extra: Partial<Pick<WorkspaceAttempt, "cancelReason">> = {},
    ): Effect.Effect<WorkspaceAttempt | null, EffectDrizzleQueryError | SqlError> => {
      return db.transaction((tx) =>
        Effect.gen(function* () {
          const [existing] = yield* tx
            .select()
            .from(workspaceAttempts)
            .where(eq(workspaceAttempts.id, id))
            .limit(1);

          if (existing === undefined) {
            return null;
          }

          const durationMs =
            existing.startedAt === null
              ? null
              : Math.max(0, finishedAt.getTime() - existing.startedAt.getTime());

          const [updated] = yield* tx
            .update(workspaceAttempts)
            .set({
              status,
              finishedAt,
              durationMs,
              ...extra,
            })
            .where(eq(workspaceAttempts.id, id))
            .returning();

          return updated ?? null;
        }),
      );
    };

    return {
      createQueuedAttempt: (input) =>
        withWorkspaceAttemptRepoError(
          "createQueuedAttempt",
          Effect.gen(function* () {
            const insert = db.insert(workspaceAttempts).values({
              id: input.id,
              ownerUserId: input.ownerUserId,
              ...(input.repositoryId === undefined ? {} : { repositoryId: input.repositoryId }),
              ...(input.repositoryProfileRevisionId === undefined
                ? {}
                : { repositoryProfileRevisionId: input.repositoryProfileRevisionId }),
              ...(input.profileRevisionId === undefined
                ? {}
                : { profileRevisionId: input.profileRevisionId }),
              ...(input.triggerType === undefined ? {} : { triggerType: input.triggerType }),
              ...(input.triggerRef === undefined ? {} : { triggerRef: input.triggerRef }),
              ...(input.requestedByUserId === undefined
                ? {}
                : { requestedByUserId: input.requestedByUserId }),
              ...(input.retryOfRunId === undefined ? {} : { retryOfRunId: input.retryOfRunId }),
              ...(input.queuedAt === undefined ? {} : { queuedAt: input.queuedAt }),
              ...(input.launchId === undefined ? {} : { launchId: input.launchId }),
              ...(input.controlScope === undefined ? {} : { controlScope: input.controlScope }),
            } satisfies NewWorkspaceAttempt);
            // Only a held scope is skipped: any other conflict (the id) still fails the insert.
            const [attempt] = yield* (
              input.controlScope === undefined
                ? insert
                : insert.onConflictDoNothing({ target: workspaceAttempts.controlScope })
            ).returning();

            if (attempt === undefined && input.controlScope !== undefined) {
              return yield* new WorkspaceControlScopeTakenError({
                controlScope: input.controlScope,
              });
            }
            if (attempt === undefined) {
              return yield* new WorkspaceAttemptRepoInvariantError({
                operation: "createQueuedAttempt",
                message: "Failed to create queued workspace attempt.",
              });
            }

            return attempt;
          }),
        ),

      getAttemptById: (id) =>
        withWorkspaceAttemptRepoError(
          "getAttemptById",
          Effect.gen(function* () {
            const [attempt] = yield* db
              .select()
              .from(workspaceAttempts)
              .where(eq(workspaceAttempts.id, id))
              .limit(1);

            return attempt;
          }),
        ),

      getAttemptSnapshotByRunId: (runId) =>
        withWorkspaceAttemptRepoError(
          "getAttemptSnapshotByRunId",
          Effect.gen(function* () {
            const [snapshot] = yield* db
              .select()
              .from(workspaceAttemptSnapshots)
              .where(eq(workspaceAttemptSnapshots.runId, runId))
              .limit(1);

            return snapshot;
          }),
        ),

      setAttemptSnapshot: (input) =>
        withWorkspaceAttemptRepoError(
          "setAttemptSnapshot",
          Effect.gen(function* () {
            const [snapshot] = yield* db
              .insert(workspaceAttemptSnapshots)
              .values({
                runId: input.runId,
                userSpecPayload: input.specPayload,
                resolvedSpecPayload: input.specPayload,
                blueprintPayload: input.specPayload,
                ...(input.profileConfigSnapshot === undefined
                  ? {}
                  : { profileConfigSnapshot: input.profileConfigSnapshot }),
                ...(input.repositoryProfileConfigSnapshot === undefined
                  ? {}
                  : { repositoryProfileConfigSnapshot: input.repositoryProfileConfigSnapshot }),
              } satisfies NewWorkspaceAttemptSnapshot)
              .onConflictDoUpdate({
                target: workspaceAttemptSnapshots.runId,
                set: {
                  userSpecPayload: input.specPayload,
                  resolvedSpecPayload: input.specPayload,
                  blueprintPayload: input.specPayload,
                  ...(input.profileConfigSnapshot === undefined
                    ? {}
                    : { profileConfigSnapshot: input.profileConfigSnapshot }),
                  ...(input.repositoryProfileConfigSnapshot === undefined
                    ? {}
                    : { repositoryProfileConfigSnapshot: input.repositoryProfileConfigSnapshot }),
                },
              })
              .returning();

            if (snapshot === undefined) {
              return yield* new WorkspaceAttemptRepoInvariantError({
                operation: "setAttemptSnapshot",
                message: `Failed to set attempt snapshot for ${input.runId}.`,
              });
            }

            return snapshot;
          }),
        ),

      markAttemptRunning: (input) =>
        withWorkspaceAttemptRepoError(
          "markAttemptRunning",
          Effect.gen(function* () {
            const startedAt = input.startedAt ?? new Date();
            const [attempt] = yield* db
              .update(workspaceAttempts)
              .set({
                status: "running",
                startedAt,
              })
              .where(eq(workspaceAttempts.id, input.id))
              .returning();

            return attempt ?? null;
          }),
        ),

      markAttemptSucceeded: (input) =>
        withWorkspaceAttemptRepoError(
          "markAttemptSucceeded",
          finalizeAttempt(input.id, "succeeded", input.finishedAt ?? new Date()),
        ),

      markAttemptFailed: (input) =>
        withWorkspaceAttemptRepoError(
          "markAttemptFailed",
          finalizeAttempt(input.id, "failed", input.finishedAt ?? new Date()),
        ),

      markAttemptCancelled: (input) =>
        withWorkspaceAttemptRepoError(
          "markAttemptCancelled",
          finalizeAttempt(input.id, "cancelled", input.finishedAt ?? new Date(), {
            cancelReason: input.cancelReason,
          }),
        ),

      listAttempts: (input = {}) =>
        withWorkspaceAttemptRepoError(
          "listAttempts",
          Effect.gen(function* () {
            const whereClauses = [
              ...(input.ownerUserId === undefined
                ? []
                : [eq(workspaceAttempts.ownerUserId, input.ownerUserId)]),
              ...(input.repositoryId === undefined
                ? []
                : [eq(workspaceAttempts.repositoryId, input.repositoryId)]),
              ...(input.statuses === undefined || input.statuses.length === 0
                ? []
                : [inArray(workspaceAttempts.status, [...input.statuses])]),
            ];

            if (whereClauses.length === 0) {
              return yield* db
                .select()
                .from(workspaceAttempts)
                .orderBy(desc(workspaceAttempts.createdAt))
                .limit(input.limit ?? 100);
            }

            return yield* db
              .select()
              .from(workspaceAttempts)
              .where(and(...whereClauses))
              .orderBy(desc(workspaceAttempts.createdAt))
              .limit(input.limit ?? 100);
          }),
        ),
    } satisfies WorkspaceAttemptRepoService;
  },
);

export const layer: Layer.Layer<WorkspaceAttemptRepo, never, SealantDB> = Layer.effect(
  WorkspaceAttemptRepo,
  make,
);
