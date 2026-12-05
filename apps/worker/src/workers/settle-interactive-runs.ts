/**
 * Settles interactive runs in the background, so a run whose session ended, or whose workspace
 * stopped, does not read "running" until someone happens to read or close its session.
 *
 * One pass reads every running interactive run and settles each the way the API settles a session
 * it reads (`reconcileSessionRecord`):
 *
 * - a live session whose leader's exit is recorded: exited, its run completed with that exit;
 * - a live session with no recorded exit whose workspace has no ready runtime (it stopped, failed,
 *   or its runtime exited): failed, with its run;
 * - a run whose sessions all ended, left running by a settle that did not finish: settled as its
 *   last session ended;
 * - a run with no session (an SSH gateway run, settled by the gateway's own update) whose
 *   workspace has no ready runtime: failed, since nothing will settle it now.
 *
 * Every write is guarded on the row not having settled, so a pass racing the API's own settle
 * writes nothing the API wrote first.
 */
import {
  type DatabaseTransaction,
  RunRepo,
  type RunRepoError,
  type RunningInteractiveRun,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceSessionRepo,
} from "@sealant/db";
import {
  RUNTIME_GONE_ENDING,
  reconcileSessionRecord,
  runExitFrom,
  type TelemetryQuery,
} from "@sealant/telemetry";
import { Effect } from "effect";

/** The pause between passes. */
export const SETTLE_INTERACTIVE_RUNS_EVERY = "30 seconds";

/** What one pass settled. */
export interface SettleInteractiveRunsReport {
  /** Runs this pass settled. */
  readonly settled: number;
  /** Runs this pass could not read or settle; the next pass tries again. */
  readonly failed: number;
}

type Requirements =
  | RunRepo
  | WorkspaceRepo
  | WorkspaceRuntimeInstanceRepo
  | WorkspaceSessionRepo
  | DatabaseTransaction
  | TelemetryQuery;

/** Whether the workspace's latest runtime is ready: a live session's daemon may still run there. */
const runtimeReady = (workspaceId: string) =>
  Effect.gen(function* () {
    const workspaces = yield* WorkspaceRepo;
    const instances = yield* WorkspaceRuntimeInstanceRepo;
    const workspace = yield* workspaces.getWorkspaceById(workspaceId);
    if (workspace === undefined || workspace.latestRunId === null) return false;
    const instance = yield* instances.getRuntimeInstanceByRunId(workspace.latestRunId);
    return instance?.status === "ready";
  });

/** Settles one run if it has ended; answers whether this pass settled it. */
const settleRun = (run: RunningInteractiveRun) =>
  Effect.gen(function* () {
    const runs = yield* RunRepo;
    const sessions = yield* WorkspaceSessionRepo;
    // A runtime read at most once per run, and only when a decision needs it.
    const ready = yield* Effect.cached(runtimeReady(run.workspaceId));
    const all = yield* sessions.listSessions({ runId: run.id });
    const live = all.filter(
      (session) => session.status === "starting" || session.status === "running",
    );

    if (live.length > 0) {
      let settled = false;
      for (const session of live) {
        const after = yield* reconcileSessionRecord(session, ready);
        if (after.status !== session.status) settled = true;
      }
      return settled;
    }

    // The newest session first: a run whose sessions all ended is settled as its last one ended.
    const last = all[0];
    if (last !== undefined) {
      const written =
        last.status === "exited"
          ? yield* runs.markRunCompleted({
              id: run.id,
              ...runExitFrom({
                ...(last.exitCode === null ? {} : { exitCode: last.exitCode }),
                ...(last.exitSignal === null ? {} : { exitSignal: last.exitSignal }),
              }),
            })
          : yield* runs.markRunFailed({
              id: run.id,
              errorMessage: last.errorMessage ?? RUNTIME_GONE_ENDING.runError,
            });
      return written !== null;
    }

    if (yield* ready) return false;
    const failed = yield* runs.markRunFailed({
      id: run.id,
      errorMessage: RUNTIME_GONE_ENDING.runError,
    });
    return failed !== null;
  });

/** One pass over every running interactive run. */
export const settleInteractiveRunsEffect: Effect.Effect<
  SettleInteractiveRunsReport,
  RunRepoError,
  Requirements
> = Effect.gen(function* () {
  const runs = yield* RunRepo;
  let settled = 0;
  let failed = 0;
  for (const run of yield* runs.listRunningInteractiveRuns()) {
    const outcome = yield* settleRun(run).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "could not settle an interactive run; the next pass tries again",
          error,
        ).pipe(Effect.annotateLogs({ runId: run.id }), Effect.as(undefined)),
      ),
    );
    if (outcome === undefined) failed += 1;
    else if (outcome) settled += 1;
  }
  return { settled, failed } satisfies SettleInteractiveRunsReport;
});
