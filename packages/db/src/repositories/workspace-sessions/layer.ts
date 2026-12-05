import { and, desc, eq, inArray } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import { workspaceSessions, type NewWorkspaceSession } from "../../schema.js";
import { describeArguments } from "../../withheld-arguments.js";
import {
  WorkspaceSessionRepo,
  type WorkspaceSessionRepoError,
  WorkspaceSessionRepoInvariantError,
  workspaceSessionRepoOperationSchema,
  type WorkspaceSessionRepoService,
  WorkspaceSessionRepoUnexpectedError,
} from "./service.js";

type WorkspaceSessionRepoOperation = typeof workspaceSessionRepoOperationSchema.Type;

const withRepoError = <A, E>(
  operation: WorkspaceSessionRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, WorkspaceSessionRepoError> => {
  return effect.pipe(
    Effect.mapError((cause) => {
      if (
        cause instanceof WorkspaceSessionRepoInvariantError ||
        cause instanceof WorkspaceSessionRepoUnexpectedError
      ) {
        return cause;
      }
      return new WorkspaceSessionRepoUnexpectedError({
        operation,
        message: cause instanceof Error ? cause.message : `${operation} failed.`,
        cause,
      });
    }),
  );
};

export const make: Effect.Effect<WorkspaceSessionRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    return {
      createSession: (input) =>
        withRepoError(
          "createSession",
          Effect.gen(function* () {
            const [session] = yield* db
              .insert(workspaceSessions)
              .values({
                id: input.id,
                workspaceId: input.workspaceId,
                runId: input.runId,
                ownerUserId: input.ownerUserId,
                // Only the program: its arguments are withheld (withheld-arguments.ts).
                argv: input.argv.slice(0, 1),
                ...(input.argv.length > 1 ? describeArguments(input.argv.slice(1)) : {}),
                ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
                cols: input.cols,
                rows: input.rows,
                ...(input.mode === undefined ? {} : { mode: input.mode }),
                ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
              } satisfies NewWorkspaceSession)
              .returning();

            if (session === undefined) {
              return yield* new WorkspaceSessionRepoInvariantError({
                operation: "createSession",
                message: "Failed to create workspace session.",
              });
            }
            return session;
          }),
        ),

      getSessionById: (id) =>
        withRepoError(
          "getSessionById",
          Effect.gen(function* () {
            const [session] = yield* db
              .select()
              .from(workspaceSessions)
              .where(eq(workspaceSessions.id, id))
              .limit(1);
            return session;
          }),
        ),

      listSessions: (input = {}) =>
        withRepoError(
          "listSessions",
          Effect.gen(function* () {
            const whereClauses = [
              ...(input.workspaceId === undefined
                ? []
                : [eq(workspaceSessions.workspaceId, input.workspaceId)]),
              ...(input.ownerUserId === undefined
                ? []
                : [eq(workspaceSessions.ownerUserId, input.ownerUserId)]),
              ...(input.runId === undefined ? [] : [eq(workspaceSessions.runId, input.runId)]),
              ...(input.statuses === undefined || input.statuses.length === 0
                ? []
                : [inArray(workspaceSessions.status, [...input.statuses])]),
            ];

            const query = db.select().from(workspaceSessions);
            const filtered = whereClauses.length === 0 ? query : query.where(and(...whereClauses));
            return yield* filtered
              .orderBy(desc(workspaceSessions.createdAt))
              .limit(input.limit ?? 100);
          }),
        ),

      markSessionRunning: (input) =>
        withRepoError(
          "markSessionRunning",
          Effect.gen(function* () {
            const [session] = yield* db
              .update(workspaceSessions)
              .set({
                status: "running",
                daemonSessionId: input.daemonSessionId,
                daemonProcessId: input.daemonProcessId,
              })
              .where(eq(workspaceSessions.id, input.id))
              .returning();
            return session ?? null;
          }),
        ),

      markSessionEnded: (input) =>
        withRepoError(
          "markSessionEnded",
          Effect.gen(function* () {
            const [session] = yield* db
              .update(workspaceSessions)
              .set({
                status: input.status,
                ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
                ...(input.exitSignal === undefined ? {} : { exitSignal: input.exitSignal }),
                ...(input.errorMessage === undefined ? {} : { errorMessage: input.errorMessage }),
                endedAt: new Date(),
              })
              // Only a session that has not ended: the first settler's outcome stands.
              .where(
                and(
                  eq(workspaceSessions.id, input.id),
                  inArray(workspaceSessions.status, ["starting", "running"]),
                ),
              )
              .returning();
            return session ?? null;
          }),
        ),

      updateSessionSize: (input) =>
        withRepoError(
          "updateSessionSize",
          Effect.gen(function* () {
            const [session] = yield* db
              .update(workspaceSessions)
              .set({ cols: input.cols, rows: input.rows })
              .where(eq(workspaceSessions.id, input.id))
              .returning();
            return session ?? null;
          }),
        ),
    } satisfies WorkspaceSessionRepoService;
  },
);

export const layer: Layer.Layer<WorkspaceSessionRepo, never, SealantDB> = Layer.effect(
  WorkspaceSessionRepo,
  make,
);
