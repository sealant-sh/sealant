/**
 * The stranded-run reaper: one pass over the run dispatches (`run_exec_dispatches`) no worker is
 * looking after.
 *
 * - A claim whose lease lapsed: its worker stopped (crashed, killed, or cut off from the database)
 *   after it started the run. Its commands may have run, in part or in full, so the run is never
 *   started again: it is failed as of unknown outcome, which frees the owner's active-run budget.
 * - An unclaimed dispatch whose wake-up was sent a while ago: the wake-up may be lost (a publish
 *   that failed after the run committed), so another is sent. Nothing has run.
 * - An unclaimed dispatch older than `UNCLAIMED_DEADLINE`: no worker took it in that long (no
 *   worker reads its kind, or none ran). Its run is failed; nothing ran.
 *
 * Each write is fenced in the database, so a pass racing a worker's renewal, finish or claim
 * changes nothing that worker holds.
 */
import { RunExecDispatchRepo } from "@sealant/db";
import type { TraceCarrier } from "@sealant/observability";
import { Clock, Duration, Effect } from "effect";

/** A dispatch's wake-up is sent again when it is still unclaimed this long after the last one. */
export const WAKE_AGAIN_AFTER = Duration.minutes(1);
/** An unclaimed dispatch this old is failed: no worker took its run. */
export const UNCLAIMED_DEADLINE = Duration.hours(24);
/** Rows each kind of repair takes per pass, so one pass stays bounded. */
const PER_PASS = 50;

export const WORKER_LOST_MESSAGE =
  "The worker running this run stopped renewing its claim before the run settled (it crashed, was stopped, or lost the database). Whether its commands ran, in part or in full, is unknown; the run is not started again.";

export const NEVER_CLAIMED_MESSAGE =
  "No worker took this run within 24 hours of its creation; nothing ran.";

export interface ReapStrandedRunsOptions<E = never> {
  /** Sends a wake-up for a dispatched run (`publishRunExecWakeUp`). */
  readonly wake: (runId: string, trace: TraceCarrier | undefined) => Effect.Effect<void, E>;
  /** For tests; defaults to `WAKE_AGAIN_AFTER`. */
  readonly wakeAgainAfter?: Duration.Duration;
  /** For tests; defaults to `UNCLAIMED_DEADLINE`. */
  readonly unclaimedDeadline?: Duration.Duration;
}

export interface ReapStrandedRunsReport {
  /** Runs failed because their worker's lease lapsed. */
  readonly workerLost: number;
  /** Unclaimed dispatches woken again. */
  readonly woken: number;
  /** Runs failed because no worker took them in time. */
  readonly neverClaimed: number;
}

export const reapStrandedRunsEffect = Effect.fn("sealant.run.reap_stranded")(function* <E = never>(
  options: ReapStrandedRunsOptions<E>,
) {
  const dispatches = yield* RunExecDispatchRepo;
  const nowMs = yield* Clock.currentTimeMillis;
  const now = new Date(nowMs);

  let workerLost = 0;
  for (const lapsed of yield* dispatches.listLapsed({ now, limit: PER_PASS })) {
    const settled = yield* dispatches.settleLapsed({
      runId: lapsed.runId,
      claimedBy: lapsed.claimedBy,
      now,
      errorMessage: WORKER_LOST_MESSAGE,
    });
    if (settled.outcome === "settled") {
      workerLost += 1;
      yield* Effect.logWarning(
        "A run's worker was lost; the run is failed, not started again",
      ).pipe(
        Effect.annotateLogs({
          runId: lapsed.runId,
          claimedBy: lapsed.claimedBy,
          leaseExpiresAt: lapsed.leaseExpiresAt.toISOString(),
        }),
      );
    }
  }

  const deadline = options.unclaimedDeadline ?? UNCLAIMED_DEADLINE;
  let neverClaimed = 0;
  const createdBefore = new Date(nowMs - Duration.toMillis(deadline));
  for (const expired of yield* dispatches.listExpiredUnclaimed({
    createdBefore,
    limit: PER_PASS,
  })) {
    const settled = yield* dispatches.expireUnclaimed({
      runId: expired.runId,
      createdBefore,
      now,
      errorMessage: NEVER_CLAIMED_MESSAGE,
    });
    if (settled.outcome === "settled") neverClaimed += 1;
  }

  let woken = 0;
  const wokenBefore = new Date(
    nowMs - Duration.toMillis(options.wakeAgainAfter ?? WAKE_AGAIN_AFTER),
  );
  for (const unclaimed of yield* dispatches.listUnclaimed({ wokenBefore, limit: PER_PASS })) {
    // A wake-up that is not sent is tried again at the next pass.
    const sent = yield* options.wake(unclaimed.runId, unclaimed.trace ?? undefined).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("A run's wake-up was not sent; the next pass tries again", error).pipe(
          Effect.annotateLogs({ runId: unclaimed.runId }),
          Effect.as(false),
        ),
      ),
    );
    if (!sent) continue;
    yield* dispatches.markWoken({ runId: unclaimed.runId, now });
    woken += 1;
  }

  return { workerLost, woken, neverClaimed } satisfies ReapStrandedRunsReport;
});
