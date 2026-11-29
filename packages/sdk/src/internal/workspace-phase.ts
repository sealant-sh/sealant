/**
 * Where a workspace's launch is, in words, and the bounds `ready()` keeps while it waits: shared by
 * the Promise facade and the Effect waits, so both say the same thing about the same launch.
 */
import type { WorkspaceDetails as WireWorkspaceDetails } from "@sealant/api-contracts";
import { WORKSPACE_GATEWAY_UNAVAILABLE_CODE } from "@sealant/api-contracts";

import type { WorkspacePhase, WorkspaceStatus } from "../types.js";

type WirePhase = NonNullable<WireWorkspaceDetails["phase"]>;

// Terminal statuses a workspace can never leave: ready()/events() fail fast (or end the stream)
// on these instead of polling out their deadline. "stopped" is terminal too — a TTL expiry or a
// concurrent stop while ready() polls must surface immediately, not as a 10-minute timeout.
// "retained" too: the executor ended and is kept for recovery; it never becomes ready.
export const FAILED_STATUSES = new Set<WorkspaceStatus>([
  "failed",
  "cancelled",
  "stopped",
  "retained",
]);
const OWNER_MAP_REFUSAL_CODES = new Set(["owner-map-unsupported", "owner-map-unverified"]);

export const readyFailureCode = (code: string | undefined): string => {
  if (code === "image-build-stalled") return "workspace_image_build_stalled";
  if (code === "image-build-timeout") return "workspace_image_build_timeout";
  if (code !== undefined && OWNER_MAP_REFUSAL_CODES.has(code)) return code;
  // A Boat deployment with no resource gateway refused a workspace that may be linked to
  // resources (created without `resources: "none"`).
  if (code === WORKSPACE_GATEWAY_UNAVAILABLE_CODE) return code;
  return "workspace_not_ready";
};

export const READY_POLL_INTERVAL_MS = 2_000;
/**
 * `ready()` looks again soon, then less often: a Docker launch is ready in about four seconds, and
 * a fixed 2 s interval answered up to 2 s after it was (1 s on average) on every launch.
 */
export const READY_FIRST_POLL_MS = 100;
export const READY_MAX_POLL_MS = 1_000;
/** `ready()`'s default readiness bound: the launch outside an image build (queued, booting). */
export const READY_TIMEOUT_MS = 10 * 60 * 1_000;
/**
 * `ready()` gives up on an image build that reported no new progress for this long, or for the
 * control plane's own stall bound plus `IMAGE_BUILD_STALL_GRACE_MS`, whichever is longer. The
 * control plane fails a stalled build itself; this covers a worker that died mid-build and was
 * never replaced. A build that never reported progress (a builder that reports none, a worker
 * that died before its first write) is given up on this long after it started, unless the caller
 * set `imageBuildTimeoutMs`.
 */
export const IMAGE_BUILD_STALL_GUARD_MS = 20 * 60 * 1_000;
export const IMAGE_BUILD_STALL_GRACE_MS = 5 * 60 * 1_000;
export const STOP_POLL_INTERVAL_MS = 1_000;
export const STOP_TIMEOUT_MS = 60 * 1_000;

/** Wire → public launch phase. */
export const toWorkspacePhase = (phase: WirePhase): WorkspacePhase => ({
  name: phase.name,
  ...(phase.since === undefined ? {} : { since: phase.since }),
  ...(phase.imageBuild === undefined
    ? {}
    : {
        imageBuild: {
          ...(phase.imageBuild.step === undefined ? {} : { step: phase.imageBuild.step }),
          ...(phase.imageBuild.steps === undefined ? {} : { steps: phase.imageBuild.steps }),
          ...(phase.imageBuild.stepName === undefined
            ? {}
            : { stepName: phase.imageBuild.stepName }),
          progressAt: phase.imageBuild.progressAt,
          ...(phase.imageBuild.stallTimeoutMs === undefined
            ? {}
            : { stallTimeoutMs: phase.imageBuild.stallTimeoutMs }),
        },
      }),
});

/** `Building the workspace image (step 2/12: RUN apt-get …)`, `Booting the workspace`. */
export const describeWorkspacePhase = (phase: WorkspacePhase): string => {
  switch (phase.name) {
    case "queued":
      return "Waiting for a worker to take the launch";
    case "boot":
      return "Booting the workspace";
    case "image-build": {
      const build = phase.imageBuild;
      if (build?.step === undefined || build.steps === undefined) {
        return "Building the workspace image";
      }
      return `Building the workspace image (step ${String(build.step)}/${String(build.steps)}${
        build.stepName === undefined ? "" : `: ${build.stepName}`
      })`;
    }
  }
};

/** `at step 2/12 (RUN apt-get …)`, or `before its first step`. */
export const describeBuildStep = (phase: WorkspacePhase | undefined): string => {
  const build = phase?.imageBuild;
  if (build?.step === undefined || build.steps === undefined) return "before its first step";
  return `at step ${String(build.step)}/${String(build.steps)}${
    build.stepName === undefined ? "" : ` (${build.stepName})`
  }`;
};

/** Two phases name the same place in the launch (same phase, same build step). */
export const samePhaseStep = (
  a: WorkspacePhase | undefined,
  b: WorkspacePhase | undefined,
): boolean =>
  a?.name === b?.name &&
  a?.imageBuild?.step === b?.imageBuild?.step &&
  a?.imageBuild?.steps === b?.imageBuild?.steps;

/** `12 min`, `90 s`. */
export const formatWait = (ms: number): string =>
  ms >= 120_000 ? `${String(Math.round(ms / 60_000))} min` : `${String(Math.round(ms / 1000))} s`;
