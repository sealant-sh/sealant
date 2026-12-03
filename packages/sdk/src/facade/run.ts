/**
 * The `Run` facade — one harness execution as the SDK exposes it. Built from a `runs.get` lookup
 * (read a past run, record outlives the workspace), from `harness.run()` (which also captures the file
 * changes inline), or from `harness.start()` (a live handle; `wait()` settles it). `result` is
 * derived from the wire status; `changes` is captured inline by `run()` and fetched by `wait()` once
 * the run is terminal (the event-sourced fileChange projection that backs reads arrives in Phase 1);
 * `artifacts` is empty until the artifact store is exposed; `record` reads via the run/record
 * endpoints.
 */
import type { Run as WireRun, RunChangesResponse } from "@sealant/api-contracts";
import { Duration, Effect } from "effect";

import { SealantEvents } from "../effect/events/service.js";
import { getRunChangesOp, getRunOp } from "../effect/operations.js";
import { awaitRunSettled, TERMINAL_RUN_STATUSES, untraced } from "../effect/runs/wait.js";
import { SealantNotImplementedError, SealantTimeoutError } from "../errors.js";
import type { Run, RunArtifacts, RunChanges, RunFileChange, RunResult } from "../types.js";
import { captureTrace, type SdkContext } from "./context.js";
import { makeRunRecord } from "./record.js";

export interface RunChangesData {
  readonly files: readonly RunFileChange[];
  readonly diff: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
}

export interface RunInit {
  readonly wire: WireRun;
  readonly changes?: RunChangesData;
}

/** Maps the wire changes shape to the facade data (shared with the run-harness execution path). */
export const toRunChangesData = (wire: RunChangesResponse): RunChangesData => ({
  files: wire.files.map((file) => ({
    path: file.path,
    change: file.change,
    ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
  })),
  diff: wire.diff,
  available: wire.available ?? true,
  ...(wire.unavailableReason === undefined ? {} : { unavailableReason: wire.unavailableReason }),
});

/** How long `wait()` waits for the run to finish when its caller sets no `timeoutMs`. */
const WAIT_TIMEOUT_MS = 30 * 60 * 1_000;

const toResult = (wire: WireRun): RunResult => ({
  status: wire.status,
  outcome: wire.status === "completed" ? "completed" : "failed",
  exitCode: wire.exitCode ?? -1,
});

const emptyArtifacts: RunArtifacts = {
  list: () => Promise.resolve([]),
  get: () =>
    Promise.reject(
      new SealantNotImplementedError("artifacts.get (artifact store wiring arrives in Phase 1)"),
    ),
};

export const makeRun = (ctx: SdkContext, init: RunInit): Run => {
  const runId = init.wire.runId;
  const changesData = init.changes;

  const changes: RunChanges = {
    files: changesData?.files ?? [],
    diff: () => Promise.resolve(changesData?.diff ?? ""),
    available: changesData?.available ?? false,
    ...(changesData === undefined
      ? { unavailableReason: "the run's changes have not been read yet" }
      : changesData.unavailableReason === undefined
        ? {}
        : { unavailableReason: changesData.unavailableReason }),
  };

  return {
    id: runId,
    result: toResult(init.wire),
    changes,
    artifacts: emptyArtifacts,
    record: makeRunRecord(ctx, runId),

    wait: async (options) => {
      const ownerUserId = ctx.config.hostLocal.ownerUserId;
      const timeoutMs = options?.timeoutMs ?? WAIT_TIMEOUT_MS;
      const signal = options?.signal;
      // The reads while it waits are their own short traces; what wait() reads once the run is
      // terminal joins the trace it was called in.
      const trace = captureTrace(ctx);
      const settle = Effect.scoped(
        Effect.gen(function* () {
          const events = yield* SealantEvents;
          const wakeups = yield* events.watch({ ownerUserId, runId });
          return yield* awaitRunSettled(wakeups, untraced(getRunOp(runId, ownerUserId)));
        }),
      );
      const current = TERMINAL_RUN_STATUSES.has(init.wire.status)
        ? init.wire
        : await ctx.runtime.run(
            timeoutMs === Infinity
              ? settle
              : settle.pipe(
                  Effect.timeoutOrElse({
                    duration: Duration.millis(timeoutMs),
                    orElse: () =>
                      Effect.fail(
                        new SealantTimeoutError(
                          `Timed out waiting for run ${runId} to reach a terminal status.`,
                          { code: "run_wait_timeout", timeoutMs },
                        ),
                      ),
                  }),
                ),
            trace,
            signal,
          );
      // Settle the changes: a handle from `harness.start()` or `runs.get()` has none captured yet,
      // so read the server-side capture now that the run is terminal.
      const settledChanges =
        changesData ??
        toRunChangesData(await ctx.runtime.run(getRunChangesOp(runId, ownerUserId), trace, signal));
      return makeRun(ctx, { wire: current, changes: settledChanges });
    },
  };
};
