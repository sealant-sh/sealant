import { and, eq, sql } from "drizzle-orm";
import { Context, Effect, Layer, Schema } from "effect";
import { SqlError } from "effect/sql/SqlError";

import { SealantDB } from "../client.js";
import {
  workspaceCredentialHomes,
  type WorkspaceCredentialHome,
} from "../schema/workspace-build-jobs.js";

export class WorkspaceCredentialHomeRepoError extends Schema.TaggedError<WorkspaceCredentialHomeRepoError>()(
  "WorkspaceCredentialHomeRepoError",
  {
    operation: Schema.String,
    message: Schema.String,
    cause: Schema.Unknown,
  },
) {}

/**
 * Another write into the same home held it past the wait (`lock_timeout`): nothing was done, and
 * trying again is safe.
 */
export class WorkspaceCredentialHomeBusyError extends Schema.TaggedError<WorkspaceCredentialHomeBusyError>()(
  "WorkspaceCredentialHomeBusyError",
  {
    message: Schema.String,
  },
) {}

/**
 * Whether a database failure is Postgres's lock timeout (55P03), anywhere in its causes: drizzle
 * wraps the driver's error in an Effect `Cause` (`SqlError/LockTimeoutError`), which is matched by
 * its rendering.
 */
const isLockTimeout = (cause: unknown, depth = 0): boolean => {
  if (depth > 6 || typeof cause !== "object" || cause === null) return false;
  if ("code" in cause && cause.code === "55P03") return true;
  // oxlint-disable-next-line typescript/no-base-to-string -- matches whatever rendering the cause gives: Effect's Cause and SqlError define their own toString.
  if (/LockTimeoutError|lock timeout/.test(String(cause))) return true;
  return "cause" in cause ? isLockTimeout(cause.cause, depth + 1) : false;
};

/** What a locked write leaves in the row once its effect succeeds. */
export type WorkspaceCredentialHomeOutcome =
  /** Nothing changes (a refusal, or a push that wrote over what is recorded). */
  | { readonly kind: "keep" }
  | {
      readonly kind: "hold";
      readonly onBehalfOfUserId: string;
      /** The hold's generation: new when the home held nothing, the held one otherwise. */
      readonly generation: string;
    }
  /** The home is released: the row is deleted. */
  | { readonly kind: "release" };

export interface WorkspaceCredentialHomeRepoService {
  readonly withLockedHome: <A, E, R>(
    input: { readonly runId: string; readonly home: string },
    use: (
      held: WorkspaceCredentialHome | undefined,
      nextFence: Effect.Effect<string, WorkspaceCredentialHomeRepoError>,
    ) => Effect.Effect<
      { readonly result: A; readonly outcome: WorkspaceCredentialHomeOutcome },
      E,
      R
    >,
  ) => Effect.Effect<A, E | WorkspaceCredentialHomeRepoError | WorkspaceCredentialHomeBusyError, R>;
  /** Every home of one instance, oldest first. */
  readonly listByRunId: (
    runId: string,
  ) => Effect.Effect<readonly WorkspaceCredentialHome[], WorkspaceCredentialHomeRepoError>;
}

export class WorkspaceCredentialHomeRepo extends Context.Service<
  WorkspaceCredentialHomeRepo,
  WorkspaceCredentialHomeRepoService
>()("@sealant/db/WorkspaceCredentialHomeRepo") {}

const toRepoError = (operation: string, cause: unknown) =>
  new WorkspaceCredentialHomeRepoError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });

const withRepoError = <A>(operation: string, effect: Effect.Effect<A, unknown>) =>
  effect.pipe(Effect.mapError((cause) => toRepoError(operation, cause)));

const homeKey = (input: { readonly runId: string; readonly home: string }) =>
  and(
    eq(workspaceCredentialHomes.runId, input.runId),
    eq(workspaceCredentialHomes.home, input.home),
  );

/**
 * The repository over a lock wait: a writer waits at most this long for another's write into the
 * same home (each bounded by its own exec timeout), never indefinitely while holding a connection.
 */
export const makeWorkspaceCredentialHomeRepoLayer = (options: {
  readonly lockTimeoutMs: number;
}): Layer.Layer<WorkspaceCredentialHomeRepo, never, SealantDB> =>
  Layer.effect(
    WorkspaceCredentialHomeRepo,
    Effect.gen(function* () {
      const db = yield* SealantDB;

      function withLockedHome<A, E, R>(
        input: { readonly runId: string; readonly home: string },
        use: (
          held: WorkspaceCredentialHome | undefined,
          nextFence: Effect.Effect<string, WorkspaceCredentialHomeRepoError>,
        ) => Effect.Effect<
          { readonly result: A; readonly outcome: WorkspaceCredentialHomeOutcome },
          E,
          R
        >,
      ): Effect.Effect<
        A,
        E | WorkspaceCredentialHomeRepoError | WorkspaceCredentialHomeBusyError,
        R
      > {
        const lockKey = `${input.runId} ${input.home}`;
        return Effect.scoped(
          Effect.gen(function* () {
            const connection = yield* db.$client.reserve;
            const execute = (statement: string, params: readonly unknown[] = []) =>
              withRepoError("withLockedHome", connection.execute(statement, params, undefined));
            // The connection goes back to the pool without the wait, even when the lock timed out.
            yield* Effect.addFinalizer(() => execute("set lock_timeout = 0").pipe(Effect.orDie));
            yield* Effect.acquireRelease(
              execute(
                `set lock_timeout = '${Math.max(1, Math.round(options.lockTimeoutMs))}ms'`,
              ).pipe(
                Effect.andThen(
                  execute("select pg_advisory_lock(hashtextextended($1, 0))", [lockKey]),
                ),
              ),
              () =>
                execute("select pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]).pipe(
                  Effect.orDie,
                ),
            );
            return yield* Effect.gen(function* () {
              const [held] = yield* withRepoError(
                "withLockedHome",
                db.select().from(workspaceCredentialHomes).where(homeKey(input)),
              );
              const nextFence = withRepoError(
                "nextFence",
                db.execute<{ readonly fence: string }>(
                  sql`select nextval(${"workspace_credential_home_fences"}::regclass)::text as fence`,
                  "objects",
                ),
              ).pipe(
                Effect.flatMap(([row]) =>
                  row === undefined
                    ? Effect.fail(
                        toRepoError("nextFence", new Error("No fencing token was issued.")),
                      )
                    : Effect.succeed(row.fence),
                ),
              );
              const { result, outcome } = yield* use(held, nextFence);
              if (outcome.kind === "release") {
                yield* withRepoError(
                  "withLockedHome",
                  db.delete(workspaceCredentialHomes).where(homeKey(input)),
                );
              } else if (outcome.kind === "hold") {
                yield* withRepoError(
                  "withLockedHome",
                  db
                    .insert(workspaceCredentialHomes)
                    .values({
                      runId: input.runId,
                      home: input.home,
                      onBehalfOfUserId: outcome.onBehalfOfUserId,
                      generation: outcome.generation,
                    })
                    .onConflictDoUpdate({
                      target: [workspaceCredentialHomes.runId, workspaceCredentialHomes.home],
                      set: {
                        onBehalfOfUserId: outcome.onBehalfOfUserId,
                        generation: outcome.generation,
                        releasing: false,
                        updatedAt: new Date(),
                      },
                    }),
                );
              }
              return result;
              // An idle reserved connection has depth -1: queries run on it directly, and each
              // transaction opened on it begins and commits on its own.
            }).pipe(Effect.provideService(db.$client.transactionService, [connection, -1]));
          }),
        ).pipe(
          Effect.mapError((error) =>
            (error instanceof SqlError || error instanceof WorkspaceCredentialHomeRepoError) &&
            isLockTimeout(error)
              ? new WorkspaceCredentialHomeBusyError({
                  message: "Another write into the home held it past the wait; try again.",
                })
              : error instanceof SqlError
                ? toRepoError("withLockedHome", error)
                : error,
          ),
        );
      }

      return {
        withLockedHome,

        listByRunId: (runId) =>
          withRepoError(
            "listByRunId",
            db
              .select()
              .from(workspaceCredentialHomes)
              .where(eq(workspaceCredentialHomes.runId, runId))
              .orderBy(workspaceCredentialHomes.createdAt, workspaceCredentialHomes.home),
          ),
      } satisfies WorkspaceCredentialHomeRepoService;
    }),
  );

export const WorkspaceCredentialHomeRepoLive: Layer.Layer<
  WorkspaceCredentialHomeRepo,
  never,
  SealantDB
> = makeWorkspaceCredentialHomeRepoLayer({ lockTimeoutMs: 20_000 });
