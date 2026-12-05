/**
 * Settling an interactive session and its run from what the run's record holds. DB-only (no daemon
 * call), so the API settles on reads and closes, and the worker settles in the background, with
 * the same rules:
 *
 * - The session's leader has an ingested `processExited`: the session exited and its run completed
 *   with the exit it recorded (an exit code, else the signal, else nothing recorded how it ended).
 * - No exit was recorded and the workspace has no ready runtime: both failed.
 * - Otherwise the session is still live, and nothing is written.
 *
 * The session's end and its run's are written in one transaction, so no interruption between them
 * leaves a finished session whose run reads "running". Both writes are guarded on the row not
 * having settled yet: of two settlers racing, the second writes nothing and reads the first's.
 */
import {
  DatabaseTransaction,
  type DatabaseTransactionError,
  RunRepo,
  type RunExit,
  type RunRepoError,
  WorkspaceSessionRepo,
  type WorkspaceSession,
  type WorkspaceSessionRepoError,
} from "@sealant/db";
import { Effect, Stream } from "effect";

import type { TelemetryQueryError } from "./errors.js";
import { TelemetryQuery } from "./query/service.js";

/** How a session's leader ended, as its `processExited` event recorded it. */
export interface SessionExit {
  readonly exitCode?: number;
  readonly exitSignal?: number;
}

/** How a session is settled. */
export type SessionEnding =
  | { readonly status: "exited"; readonly exit: SessionExit }
  | {
      readonly status: "failed";
      /** Kept on the session row. */
      readonly sessionError: string;
      /** Kept on the run row. */
      readonly runError: string;
    };

export type SessionSettlementError =
  | WorkspaceSessionRepoError
  | RunRepoError
  | DatabaseTransactionError;

/** The session and run messages a session gets when its workspace's runtime is gone. */
export const RUNTIME_GONE_ENDING = {
  status: "failed",
  sessionError: "Workspace runtime is gone; the session did not settle cleanly.",
  runError: "Workspace runtime is gone; interactive session did not settle cleanly.",
} as const satisfies SessionEnding;

/**
 * The run's exit from a session's exit: its code, else the signal that ended it, else that nothing
 * recorded how it ended. Never an exit code the program did not have.
 */
export const runExitFrom = (exit: SessionExit): RunExit =>
  exit.exitCode !== undefined
    ? { exitCode: exit.exitCode }
    : exit.exitSignal !== undefined
      ? { exitSignal: exit.exitSignal }
      : { exitUnrecorded: true };

/** The ingested `processExited` of the session's leader, if the record holds one. */
export const findSessionExit = (
  session: WorkspaceSession,
): Effect.Effect<SessionExit | undefined, TelemetryQueryError, TelemetryQuery> =>
  Effect.gen(function* () {
    if (session.daemonProcessId === null) {
      return undefined;
    }
    const query = yield* TelemetryQuery;
    const entries = yield* Stream.runCollect(
      query.getTimeline(session.runId, { cases: ["processExited"] }),
    );
    for (const entry of entries) {
      if (entry.processId !== session.daemonProcessId) {
        continue;
      }
      const ref = entry.ref;
      if (typeof ref === "object" && ref !== null) {
        const record = ref as { exitCode?: unknown; signal?: unknown };
        return {
          ...(typeof record.exitCode === "number" ? { exitCode: record.exitCode } : {}),
          ...(typeof record.signal === "number" ? { exitSignal: record.signal } : {}),
        } satisfies SessionExit;
      }
      return {} satisfies SessionExit;
    }
    return undefined;
  });

/**
 * Settles the session and its run as `ending`, in one transaction, and answers the session as it
 * now reads. A session another settler ended first is left as that one wrote it, run included.
 */
export const settleSessionRecord = (
  session: Pick<WorkspaceSession, "id" | "runId">,
  ending: SessionEnding,
): Effect.Effect<
  WorkspaceSession | undefined,
  SessionSettlementError,
  WorkspaceSessionRepo | RunRepo | DatabaseTransaction
> =>
  Effect.gen(function* () {
    const sessions = yield* WorkspaceSessionRepo;
    const runs = yield* RunRepo;
    const transaction = yield* DatabaseTransaction;
    const ended = yield* transaction.run(
      Effect.gen(function* () {
        const updated = yield* sessions.markSessionEnded(
          ending.status === "exited"
            ? {
                id: session.id,
                status: "exited",
                ...(ending.exit.exitCode === undefined ? {} : { exitCode: ending.exit.exitCode }),
                ...(ending.exit.exitSignal === undefined
                  ? {}
                  : { exitSignal: ending.exit.exitSignal }),
              }
            : { id: session.id, status: "failed", errorMessage: ending.sessionError },
        );
        // Another settler ended it first, and settled its run in the same transaction.
        if (updated === null) return undefined;
        yield* ending.status === "exited"
          ? runs.markRunCompleted({ id: session.runId, ...runExitFrom(ending.exit) })
          : runs.markRunFailed({ id: session.runId, errorMessage: ending.runError });
        return updated;
      }),
    );
    return ended ?? (yield* sessions.getSessionById(session.id));
  }).pipe(
    Effect.withSpan("sealant.session.settle", {
      attributes: {
        "sealant.session_id": session.id,
        "sealant.run_id": session.runId,
        "sealant.session.status": ending.status,
      },
    }),
  );

/**
 * Settles `session` from its record when it has ended: exited on a recorded exit, failed when
 * `runtimeReady` says its workspace has no ready runtime. A session that has ended, or is still
 * live, is answered as it is.
 */
export const reconcileSessionRecord = <E, R>(
  session: WorkspaceSession,
  runtimeReady: Effect.Effect<boolean, E, R>,
): Effect.Effect<
  WorkspaceSession,
  E | TelemetryQueryError | SessionSettlementError,
  R | TelemetryQuery | WorkspaceSessionRepo | RunRepo | DatabaseTransaction
> =>
  Effect.gen(function* () {
    if (session.status !== "starting" && session.status !== "running") {
      return session;
    }
    const exit = yield* findSessionExit(session);
    if (exit !== undefined) {
      return (yield* settleSessionRecord(session, { status: "exited", exit })) ?? session;
    }
    if (!(yield* runtimeReady)) {
      return (yield* settleSessionRecord(session, RUNTIME_GONE_ENDING)) ?? session;
    }
    return session;
  });
