import { and, eq, sql } from "drizzle-orm";
import { Cause, Config, Effect, Layer } from "effect";
import { SqlError } from "effect/sql/SqlError";

import { SealantDB } from "../../client/service.js";
import {
  workspaceCredentialHomes,
  type WorkspaceCredentialHome,
} from "../../schema/workspace-build-jobs.js";
import {
  WorkspaceCredentialHomeBusyError,
  type WorkspaceCredentialHomeOutcome,
  WorkspaceCredentialHomeRepo,
  WorkspaceCredentialHomeRepoError,
  type WorkspaceCredentialHomeRepoService,
} from "./service.js";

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

const toRepoError = (operation: string, cause: unknown) =>
  new WorkspaceCredentialHomeRepoError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });

const withRepoError = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.mapError((cause) => toRepoError(operation, cause)));

const homeKey = (input: { readonly runId: string; readonly home: string }) =>
  and(
    eq(workspaceCredentialHomes.runId, input.runId),
    eq(workspaceCredentialHomes.home, input.home),
  );

/**
 * How long a writer waits for another's write into the same home (each bounded by its own exec
 * timeout), never indefinitely while holding a connection. Tests shorten it through a
 * `ConfigProvider`.
 */
export const WorkspaceCredentialHomeLockTimeoutMs: Config.Config<number> = Config.Int(
  "SEALANT_CREDENTIAL_HOME_LOCK_TIMEOUT_MS",
).pipe(Config.withDefault(20_000));

const make: Effect.Effect<WorkspaceCredentialHomeRepoService, Config.ConfigError, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const lockTimeoutMs = yield* WorkspaceCredentialHomeLockTimeoutMs;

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
          // A finalizer's statement fails when the connection is already broken; the pool then
          // drops it, and the lock and the setting go with its session. Nothing to do but say so.
          const bestEffort = (
            what: string,
            statement: Effect.Effect<unknown, WorkspaceCredentialHomeRepoError>,
          ) =>
            statement.pipe(
              Effect.asVoid,
              Effect.catch((error) =>
                Effect.logWarning(
                  `Credential home ${input.home}: ${what} failed.`,
                  Cause.fail(error),
                ),
              ),
            );
          // The connection goes back to the pool without the wait, even when the lock timed out.
          yield* Effect.addFinalizer(() =>
            bestEffort("resetting the lock wait", execute("set lock_timeout = 0")),
          );
          // The wait for another writer is interruptible (a shutdown, a caller giving up). The
          // unlock is registered before it starts, so it runs however the scope closes: after a
          // lock that was granted, and after a wait that was interrupted, where it queues behind
          // the wait on this connection and so releases a lock granted as the interruption landed.
          // Unlocking a lock this session does not hold changes nothing.
          yield* Effect.uninterruptibleMask((restore) =>
            Effect.addFinalizer(() =>
              bestEffort(
                "releasing the lock",
                execute("select pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]),
              ),
            ).pipe(
              Effect.andThen(
                restore(
                  execute(`set lock_timeout = '${Math.max(1, Math.round(lockTimeoutMs))}ms'`).pipe(
                    Effect.andThen(
                      execute("select pg_advisory_lock(hashtextextended($1, 0))", [lockKey]),
                    ),
                  ),
                ),
              ),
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
                  ? Effect.fail(toRepoError("nextFence", new Error("No fencing token was issued.")))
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
  });

export const layer: Layer.Layer<WorkspaceCredentialHomeRepo, Config.ConfigError, SealantDB> =
  Layer.effect(WorkspaceCredentialHomeRepo, make);
