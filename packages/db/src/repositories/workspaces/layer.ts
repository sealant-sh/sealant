import { and, desc, eq, inArray } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import { constraintViolationOf } from "../../constraint-violation.js";
import {
  workspaceRunLinks,
  workspaces,
  type NewWorkspace,
  type NewWorkspaceRunLink,
} from "../../schema.js";
import {
  WorkspaceRepo,
  type WorkspaceRepoError,
  WorkspaceRepoInvariantError,
  workspaceRepoOperationSchema,
  type WorkspaceRepoService,
  WorkspaceRepoUnexpectedError,
  WorkspaceForeignKeyViolationError,
  WorkspaceUniqueViolationError,
} from "./service.js";

type WorkspaceRepoOperation = typeof workspaceRepoOperationSchema.Type;

const mapWorkspaceRepoError = (
  operation: WorkspaceRepoOperation,
  cause: unknown,
): WorkspaceRepoError => {
  if (
    cause instanceof WorkspaceRepoInvariantError ||
    cause instanceof WorkspaceRepoUnexpectedError
  ) {
    return cause;
  }

  return new WorkspaceRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

const withWorkspaceRepoError = <A, E>(
  operation: WorkspaceRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, WorkspaceRepoError> => {
  return effect.pipe(Effect.mapError((cause) => mapWorkspaceRepoError(operation, cause)));
};

export const make: Effect.Effect<WorkspaceRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    return {
      createWorkspace: (input) =>
        Effect.gen(function* () {
          const [workspace] = yield* db
            .insert(workspaces)
            .values({
              id: input.id,
              name: input.name,
              ownerUserId: input.ownerUserId,
              ...(input.repositoryId === undefined ? {} : { repositoryId: input.repositoryId }),
              ...(input.repositoryProfileRevisionId === undefined
                ? {}
                : { repositoryProfileRevisionId: input.repositoryProfileRevisionId }),
              ...(input.profileRevisionId === undefined
                ? {}
                : { profileRevisionId: input.profileRevisionId }),
              ...(input.requestedByUserId === undefined
                ? {}
                : { requestedByUserId: input.requestedByUserId }),
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
              ...(input.idempotencyKey === undefined
                ? {}
                : { idempotencyKey: input.idempotencyKey }),
              ...(input.sshUser === undefined ? {} : { sshUser: input.sshUser }),
            } satisfies NewWorkspace)
            .returning()
            .pipe(
              Effect.mapError((error) => {
                switch (constraintViolationOf(error)) {
                  case "unique":
                    return new WorkspaceUniqueViolationError({
                      message: "Another workspace of this owner holds the same key.",
                    });
                  case "foreign-key":
                    return new WorkspaceForeignKeyViolationError({
                      message:
                        "The workspace names an owner, requester or repository that does not exist.",
                    });
                  case undefined:
                    return error;
                }
              }),
            );

          if (workspace === undefined) {
            return yield* new WorkspaceRepoInvariantError({
              operation: "createWorkspace",
              message: "Failed to create workspace.",
            });
          }

          return workspace;
        }).pipe(
          Effect.mapError((cause) =>
            cause instanceof WorkspaceUniqueViolationError ||
            cause instanceof WorkspaceForeignKeyViolationError
              ? cause
              : mapWorkspaceRepoError("createWorkspace", cause),
          ),
        ),

      getWorkspaceByAttemptId: (attemptId) =>
        withWorkspaceRepoError(
          "getWorkspaceByAttemptId",
          Effect.gen(function* () {
            const link = yield* db.query.workspaceRunLinks.findFirst({
              where: { runId: attemptId },
              with: { workspace: true },
            });

            return link?.workspace ?? undefined;
          }),
        ),

      getWorkspaceByIdempotencyKey: (input) =>
        withWorkspaceRepoError(
          "getWorkspaceByIdempotencyKey",
          Effect.gen(function* () {
            const [workspace] = yield* db
              .select()
              .from(workspaces)
              .where(
                and(
                  eq(workspaces.ownerUserId, input.ownerUserId),
                  eq(workspaces.idempotencyKey, input.idempotencyKey),
                ),
              )
              .limit(1);
            return workspace;
          }),
        ),

      getWorkspaceById: (id) =>
        withWorkspaceRepoError(
          "getWorkspaceById",
          Effect.gen(function* () {
            return yield* db.query.workspaces.findFirst({ where: { id } });
          }),
        ),

      linkWorkspaceAttempt: (input) =>
        withWorkspaceRepoError(
          "linkWorkspaceAttempt",
          db.transaction((tx) =>
            Effect.gen(function* () {
              const [link] = yield* tx
                .insert(workspaceRunLinks)
                .values({
                  workspaceId: input.workspaceId,
                  runId: input.attemptId,
                  ...(input.relation === undefined ? {} : { relation: input.relation }),
                  ...(input.linkedAt === undefined ? {} : { linkedAt: input.linkedAt }),
                } satisfies NewWorkspaceRunLink)
                .onConflictDoUpdate({
                  target: [workspaceRunLinks.workspaceId, workspaceRunLinks.runId],
                  set: {
                    relation: input.relation ?? "launch",
                    linkedAt: input.linkedAt ?? new Date(),
                  },
                })
                .returning();

              if (link === undefined) {
                return yield* new WorkspaceRepoInvariantError({
                  operation: "linkWorkspaceAttempt",
                  message: "Failed to link workspace attempt.",
                });
              }

              yield* tx
                .update(workspaces)
                .set({ latestRunId: link.runId })
                .where(eq(workspaces.id, link.workspaceId));

              return link;
            }),
          ),
        ),

      listWorkspaces: (input = {}) =>
        withWorkspaceRepoError(
          "listWorkspaces",
          Effect.gen(function* () {
            const whereClauses = [
              ...(input.ownerUserId === undefined
                ? []
                : [eq(workspaces.ownerUserId, input.ownerUserId)]),
              ...(input.repositoryId === undefined
                ? []
                : [eq(workspaces.repositoryId, input.repositoryId)]),
              ...(input.statuses === undefined || input.statuses.length === 0
                ? []
                : [inArray(workspaces.status, [...input.statuses])]),
            ];

            if (whereClauses.length === 0) {
              return yield* db
                .select()
                .from(workspaces)
                .orderBy(desc(workspaces.createdAt))
                .limit(input.limit ?? 100);
            }

            return yield* db
              .select()
              .from(workspaces)
              .where(and(...whereClauses))
              .orderBy(desc(workspaces.createdAt))
              .limit(input.limit ?? 100);
          }),
        ),

      listWorkspaceAttemptLinks: (workspaceId, limit = 100) =>
        withWorkspaceRepoError(
          "listWorkspaceAttemptLinks",
          db.query.workspaceRunLinks.findMany({
            where: { workspaceId },
            orderBy: { linkedAt: "desc" },
            limit,
          }),
        ),

      setWorkspaceName: (input) =>
        withWorkspaceRepoError(
          "setWorkspaceName",
          Effect.gen(function* () {
            const [workspace] = yield* db
              .update(workspaces)
              .set({ name: input.name })
              .where(eq(workspaces.id, input.id))
              .returning();

            return workspace ?? null;
          }),
        ),

      setWorkspaceSshUser: (input) =>
        withWorkspaceRepoError(
          "setWorkspaceSshUser",
          Effect.gen(function* () {
            const [workspace] = yield* db
              .update(workspaces)
              .set({ sshUser: input.sshUser })
              .where(eq(workspaces.id, input.id))
              .returning();

            return workspace ?? null;
          }),
        ),

      setWorkspaceBinds: (input) =>
        withWorkspaceRepoError(
          "setWorkspaceBinds",
          Effect.gen(function* () {
            const [workspace] = yield* db
              .update(workspaces)
              .set({ binds: [...input.binds] })
              .where(eq(workspaces.id, input.id))
              .returning();

            return workspace ?? null;
          }),
        ),

      setWorkspaceExpiry: (input) =>
        withWorkspaceRepoError(
          "setWorkspaceExpiry",
          Effect.gen(function* () {
            const [workspace] = yield* db
              .update(workspaces)
              .set({ expiresAt: input.expiresAt })
              .where(eq(workspaces.id, input.id))
              .returning();

            return workspace ?? null;
          }),
        ),

      setWorkspaceStatus: (input) =>
        withWorkspaceRepoError(
          "setWorkspaceStatus",
          Effect.gen(function* () {
            const [workspace] = yield* db
              .update(workspaces)
              .set({ status: input.status })
              .where(
                and(
                  eq(workspaces.id, input.id),
                  ...(input.ifLatestRunId === undefined
                    ? []
                    : [eq(workspaces.latestRunId, input.ifLatestRunId)]),
                  ...(input.ifStatusIn === undefined
                    ? []
                    : [inArray(workspaces.status, [...input.ifStatusIn])]),
                ),
              )
              .returning();

            return workspace ?? null;
          }),
        ),
    } satisfies WorkspaceRepoService;
  },
);

export const layer: Layer.Layer<WorkspaceRepo, never, SealantDB> = Layer.effect(
  WorkspaceRepo,
  make,
);
