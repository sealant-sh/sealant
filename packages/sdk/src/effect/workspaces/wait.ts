/**
 * Waiting on a workspace: until it is ready (`awaitReady`), and until its runtime is gone after a
 * stop (`awaitStopped`). Each subscribes to the workspace's events first, reads it, and reads again
 * when it changes, when the control plane says events may have been missed, or when a bound the
 * wait keeps comes due. With no push channel (a control plane from before `GET /v1/events`, a key
 * that may not read it) each falls back to reading on a short backoff.
 *
 * The bounds are kept on a clock that only moves forward (`Clock.monotonicTimeNanos`), never on the
 * control plane's timestamps or the wall clock.
 */
import type { WorkspaceDetails } from "@sealant/api-contracts";
import { Clock, Effect, Option, Stream } from "effect";

import { elapsed } from "../../internal/clock.js";
import {
  describeBuildStep,
  describeWorkspacePhase,
  FAILED_STATUSES,
  formatWait,
  IMAGE_BUILD_STALL_GRACE_MS,
  IMAGE_BUILD_STALL_GUARD_MS,
  READY_FIRST_POLL_MS,
  READY_MAX_POLL_MS,
  READY_POLL_INTERVAL_MS,
  samePhaseStep,
  STOP_POLL_INTERVAL_MS,
  toWorkspacePhase,
} from "../../internal/workspace-phase.js";
import { SealantWaitTimeoutError, WorkspaceSettledError } from "../errors.js";
import { done, observe, waitFor } from "../events/observe.js";
import type { Wakeups } from "../events/service.js";
import { getWorkspaceOp } from "../operations.js";
import { READ_RETRY_BUDGET_MS, retryWorkspaceRead } from "../read-retry.js";

/** Milliseconds on the fiber's monotonic clock. */
const now: Effect.Effect<number> = Effect.map(
  Clock.monotonicTimeNanos,
  (nanos) => Number(nanos) / 1_000_000,
);

/** One read of the workspace, its transient failures retried within `roomMs`. */
const readWithin = (workspaceId: string, ownerUserId: string, roomMs: number) =>
  // The retry's own deadline is on `elapsed()`, the process's monotonic clock.
  retryWorkspaceRead(getWorkspaceOp(workspaceId, ownerUserId), {
    workspaceId,
    deadline: elapsed() + roomMs,
  });

const timedOut = (code: string, message: string) =>
  Effect.fail(new SealantWaitTimeoutError({ operation: "Workspaces.waitReady", code, message }));

export interface AwaitReadyOptions {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  /** The readiness bound, spent only outside an image build. */
  readonly readyTimeoutMs: number;
  /** The image build's own bound; none by default (a stalled build is still given up on). */
  readonly imageBuildTimeoutMs: number | undefined;
}

/**
 * Waits until the workspace is `ready`. Fails with `WorkspaceSettledError` when it settles where
 * it never will be (failed, cancelled, stopped, retained), and with `SealantWaitTimeoutError` when
 * a bound runs out: `workspace_ready_timeout` (queued or booting for longer than `readyTimeoutMs`),
 * `workspace_image_build_timeout` (building for longer than `imageBuildTimeoutMs`), or
 * `workspace_image_build_stalled` (a build that stopped reporting progress).
 */
export const awaitReady = (wakeups: Wakeups, options: AwaitReadyOptions) =>
  Effect.gen(function* () {
    const { workspaceId, ownerUserId, readyTimeoutMs, imageBuildTimeoutMs } = options;
    const startedAt = yield* now;
    // Time since the last look is spent building when the last look saw a build.
    let buildMs = 0;
    let lastReadAt = startedAt;
    let building = false;
    // The build's last reported output, and when THIS client saw it change: the stall guard runs
    // on the client's own clock, never on the control plane's timestamps.
    let progressAt: string | undefined;
    let progressSeenAt = startedAt;
    let poll = READY_FIRST_POLL_MS;

    const read = Effect.flatMap(now, (at) => {
      if (!building) {
        return readWithin(
          workspaceId,
          ownerUserId,
          Math.max(0, readyTimeoutMs - (at - startedAt - buildMs)),
        );
      }
      const buildRoom =
        imageBuildTimeoutMs === undefined
          ? READ_RETRY_BUDGET_MS
          : Math.max(0, imageBuildTimeoutMs - (buildMs + (at - lastReadAt)));
      return readWithin(workspaceId, ownerUserId, buildRoom);
    });

    const step = (details: WorkspaceDetails) =>
      Effect.gen(function* () {
        const at = yield* now;
        if (building) buildMs += at - lastReadAt;
        lastReadAt = at;
        // The control plane reports `ready` only once the workspace's daemon accepts connections.
        if (details.status === "ready") return done(details);
        if (FAILED_STATUSES.has(details.status)) {
          const reason = details.error === undefined ? "" : `: ${details.error.message}`;
          return yield* new WorkspaceSettledError({
            workspaceId,
            status: details.status,
            message: `Workspace ${workspaceId} reached terminal status "${details.status}" before becoming ready${reason}`,
            ...(details.error === undefined ? {} : { error: details.error }),
          });
        }

        const phase = details.phase === undefined ? undefined : toWorkspacePhase(details.phase);
        const wasBuilding = building;
        building = phase?.name === "image-build";
        // How long until the bound nearest to running out does, so a wait never sleeps past one.
        let untilBound: number;
        if (building) {
          // The stall clock runs from when this client first saw the build, and restarts each time
          // the build reports new progress. A reclaimed build reports none until its new worker
          // writes: that does not restart it, so workers that keep dying before their first write
          // are given up on too.
          if (!wasBuilding) {
            progressAt = undefined;
            progressSeenAt = at;
          }
          const reported = phase?.imageBuild?.progressAt;
          if (reported !== undefined && reported !== progressAt) {
            progressAt = reported;
            progressSeenAt = at;
          }
          if (imageBuildTimeoutMs !== undefined && buildMs > imageBuildTimeoutMs) {
            return yield* timedOut(
              "workspace_image_build_timeout",
              `The image build for workspace ${workspaceId} took longer than ${formatWait(imageBuildTimeoutMs)} (imageBuildTimeoutMs); it was ${describeBuildStep(phase)}.`,
            );
          }
          // A build that reports progress is given up on once it stops (past the control plane's
          // own stall bound, which should have failed it). One that never reported any is given up
          // on after IMAGE_BUILD_STALL_GUARD_MS, unless the caller bounded the build itself.
          const stallBoundMs =
            progressAt === undefined
              ? imageBuildTimeoutMs === undefined
                ? IMAGE_BUILD_STALL_GUARD_MS
                : undefined
              : Math.max(
                  IMAGE_BUILD_STALL_GUARD_MS,
                  (phase?.imageBuild?.stallTimeoutMs ?? 0) + IMAGE_BUILD_STALL_GRACE_MS,
                );
          if (stallBoundMs !== undefined && at - progressSeenAt > stallBoundMs) {
            return yield* timedOut(
              "workspace_image_build_stalled",
              progressAt === undefined
                ? `The image build for workspace ${workspaceId} reported no progress in the ${formatWait(at - progressSeenAt)} since it started (its builder reports none, or its worker stopped); pass imageBuildTimeoutMs to wait longer for a builder that reports none.`
                : `The image build for workspace ${workspaceId} reported no progress for ${formatWait(at - progressSeenAt)}; it was ${describeBuildStep(phase)}.`,
            );
          }
          untilBound = Math.min(
            stallBoundMs === undefined ? Infinity : stallBoundMs - (at - progressSeenAt),
            imageBuildTimeoutMs === undefined ? Infinity : imageBuildTimeoutMs - buildMs,
          );
        } else {
          progressAt = undefined;
          const spent = at - startedAt - buildMs;
          if (spent > readyTimeoutMs) {
            return yield* timedOut(
              "workspace_ready_timeout",
              `Timed out waiting for workspace ${workspaceId} to become ready${
                phase === undefined ? "" : ` (${describeWorkspacePhase(phase).toLowerCase()})`
              }.`,
            );
          }
          untilBound = readyTimeoutMs - spent;
        }
        const wake = waitFor({
          poll,
          // Just past the bound, so the read after it sees it run out.
          ...(Number.isFinite(untilBound) ? { atMost: Math.max(0, untilBound) + 1 } : {}),
        });
        poll = Math.min(poll * 2, READY_MAX_POLL_MS);
        return wake;
      });

    return yield* observe(wakeups, read, step);
  });

/** How `awaitStopped` ended. */
export type StopObservation =
  | { readonly kind: "stopped"; readonly details: WorkspaceDetails }
  | { readonly kind: "kept"; readonly details: WorkspaceDetails }
  | { readonly kind: "unsettled"; readonly details: WorkspaceDetails };

export interface AwaitStoppedOptions {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  /** How long to wait for the runtime to go. */
  readonly timeoutMs: number;
  /** Whether what was read is a workspace the stop will not remove (kept for recovery). */
  readonly kept: (details: WorkspaceDetails) => boolean;
}

/**
 * Waits until no runtime of the workspace is left: `stopped` once it is stopped, cancelled (a stop
 * before the image was built), or failed with no runtime (the build failed); `kept` when `kept`
 * says the stop will not remove it; `unsettled`, with what was read last, once `timeoutMs` passes.
 */
export const awaitStopped = (wakeups: Wakeups, options: AwaitStoppedOptions) =>
  Effect.gen(function* () {
    const { workspaceId, ownerUserId, timeoutMs } = options;
    const deadline = (yield* now) + timeoutMs;
    const read = Effect.flatMap(now, (at) =>
      readWithin(workspaceId, ownerUserId, Math.max(0, deadline - at)),
    );
    const step = (details: WorkspaceDetails) =>
      Effect.map(now, (at) => {
        if (
          details.status === "stopped" ||
          details.status === "cancelled" ||
          (details.status === "failed" && details.runtime === undefined)
        ) {
          return done<StopObservation>({ kind: "stopped", details });
        }
        if (options.kept(details)) return done<StopObservation>({ kind: "kept", details });
        if (at > deadline) return done<StopObservation>({ kind: "unsettled", details });
        return waitFor({ poll: STOP_POLL_INTERVAL_MS, atMost: Math.max(0, deadline - at) + 1 });
      });
    return yield* observe(wakeups, read, step);
  });

/** Two reads that say the same about where the launch is. */
const sameLaunchPlace = (a: WorkspaceDetails, b: WorkspaceDetails): boolean =>
  a.status === b.status &&
  samePhaseStep(
    a.phase === undefined ? undefined : toWorkspacePhase(a.phase),
    b.phase === undefined ? undefined : toWorkspacePhase(b.phase),
  );

/**
 * The workspace each time its status or launch step moves, starting with how it is now, read
 * with `read` on each wake-up. Ends once it is ready or settled.
 */
export const workspaceChanges = <E, R>(
  wakeups: Wakeups,
  read: Effect.Effect<WorkspaceDetails, E, R>,
): Stream.Stream<WorkspaceDetails, E, R> =>
  Stream.paginate(
    Option.none<WorkspaceDetails>(),
    Effect.fnUntraced(function* (last) {
      if (Option.isSome(last)) yield* wakeups.next({ poll: READY_POLL_INTERVAL_MS });
      const details = yield* read;
      const moved = Option.isNone(last) || !sameLaunchPlace(last.value, details);
      const settled = details.status === "ready" || FAILED_STATUSES.has(details.status);
      return [
        moved ? [details] : [],
        settled ? Option.none() : Option.some(Option.some(details)),
      ] as const;
    }),
  );
