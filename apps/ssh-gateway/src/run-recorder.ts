import { TrimmedNonEmpty } from "@sealant/validators/schema";
import {
  splitWorkingTreeChanges,
  workingTreeChangesScript,
} from "@sealant/workspaces/git/working-tree-changes";
import { Schema } from "effect";

/*
Interactive-run recording (the consolidated run model: a run is a recorded session of work in a
workspace by ANY actor, human or harness).

One SSH client connection = one run. The gateway registers the run before the first daemon channel
opens, threads its id through the daemon as the execution id (so the ingester attributes the
session's telemetry to it), and on disconnect captures the working-tree diff and marks the run
completed. Recording is BEST-EFFORT by design: an API hiccup must never block SSH access — failures
log loudly and the session proceeds unrecorded.

Known, accepted gaps (v1):
- Concurrent runs share one working tree, so the end-of-session diff is only crisp when runs do not
  overlap — same caveat as harness runs.
- A gateway that stops (a deploy) finishes each closing connection's run before it exits, within a
  deadline. One that dies outright leaves its runs "running" until the workspace's runtime stops,
  when the worker's settle pass fails them: nothing yet tells a live gateway's run from a dead one's.
*/

const createRunResponseSchema = Schema.Struct({ runId: TrimmedNonEmpty });

/** Matches the run-exec worker's capture; the workspace repo checkout path baked into the image. */
const REPO_WORKDIR = "/workspace/repo";

/** The internal harness id recorded for human SSH sessions (no harness runs; a person does). */
export const SSH_HARNESS_ID = "ssh";

export interface RunRecorderConfig {
  readonly apiBaseUrl: string;
  /** `WORKSPACE_SSH_GATEWAY_TOKEN`: what admits the recorder's two calls to the control plane. */
  readonly gatewayToken: string;
}

export interface FileChange {
  readonly path: string;
  readonly change: "added" | "modified" | "deleted" | "renamed";
}

/** Parse `git diff --name-status` output into the wire change list (mirrors the run-exec worker). */
export const parseNameStatus = (output: string): FileChange[] => {
  const files: FileChange[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const parts = trimmed.split(/\s+/);
    const code = parts[0] ?? "";
    const change: FileChange["change"] = code.startsWith("A")
      ? "added"
      : code.startsWith("D")
        ? "deleted"
        : code.startsWith("R")
          ? "renamed"
          : "modified";
    const path = parts.slice(1).join(" ");
    if (path.length > 0) {
      files.push({ path, change });
    }
  }
  return files;
};

/** How long one call to the control plane may take before it counts as failed. */
const REQUEST_TIMEOUT_MS = 5_000;

const postJson = async (
  url: URL,
  method: "POST" | "PATCH",
  body: unknown,
  gatewayToken: string,
): Promise<{ ok: boolean; status: number; payload: unknown }> => {
  const response = await fetch(url, {
    method,
    // The gateway's own secret: the control plane admits it to the run recorder and holds it to
    // interactive ssh runs. Without it a closed control plane answers 401 and nothing is recorded.
    headers: {
      "content-type": "application/json",
      "x-sealant-gateway-token": gatewayToken,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const payload: unknown = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, payload };
};

/**
 * Register the interactive run for an SSH connection and mark it running. Returns undefined when
 * recording is unavailable (logged; the session proceeds unrecorded).
 */
export const startInteractiveRun = async (input: {
  readonly config: RunRecorderConfig;
  readonly workspaceId: string;
  readonly ownerUserId: string;
}): Promise<string | undefined> => {
  try {
    const created = await postJson(
      new URL("/v1/runs", input.config.apiBaseUrl),
      "POST",
      {
        workspaceId: input.workspaceId,
        ownerUserId: input.ownerUserId,
        harnessId: SSH_HARNESS_ID,
        mode: "interactive",
      },
      input.config.gatewayToken,
    );
    if (!created.ok) {
      throw new Error(`createRun responded ${created.status}`);
    }
    const { runId } = Schema.decodeUnknownSync(createRunResponseSchema)(created.payload);

    const running = await postJson(
      new URL(`/v1/runs/${encodeURIComponent(runId)}`, input.config.apiBaseUrl),
      "PATCH",
      { ownerUserId: input.ownerUserId, status: "running" },
      input.config.gatewayToken,
    );
    if (!running.ok) {
      throw new Error(`markRunning responded ${running.status}`);
    }
    return runId;
  } catch (error) {
    console.error("[ssh-gateway] interactive-run recording unavailable; session unrecorded", {
      workspaceId: input.workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
};

/** The pauses before each further try at marking a run completed. */
const COMPLETE_RETRY_DELAYS_MS: readonly number[] = [250, 1_000];

/**
 * Finalize the interactive run on disconnect: capture the working-tree diff over the still-open
 * control connection (best-effort), then mark the run completed. `captureOutput` runs a shell
 * command in the workspace repo and returns its output (the gateway supplies `execCapture`).
 */
export const finalizeInteractiveRun = async (input: {
  readonly config: RunRecorderConfig;
  readonly runId: string;
  /** The run's owner: an update that names no owner finds no run. */
  readonly ownerUserId: string;
  readonly captureOutput:
    | ((
        command: string,
        cwd: string,
      ) => Promise<{
        readonly output: string;
        readonly exitCode: number | null | undefined;
      }>)
    | undefined;
}): Promise<void> => {
  // What the reading established: the changes it read (empty when nothing changed), that it
  // failed, or nothing when no reading ran. Only a reading that exited 0 is a reading.
  let changes:
    | { readonly diff: string; readonly changedFiles: FileChange[] }
    | { readonly changesReadFailed: true }
    | Record<string, never> = {};
  if (input.captureOutput !== undefined) {
    try {
      // Staged in a throwaway index: the user's own index is never written by the recording.
      const result = await input.captureOutput(workingTreeChangesScript(), REPO_WORKDIR);
      if (result.exitCode === 0) {
        const captured = splitWorkingTreeChanges(result.output);
        changes = {
          diff: captured.diff,
          changedFiles: parseNameStatus(captured.nameStatus),
        };
      } else {
        changes = { changesReadFailed: true };
      }
    } catch {
      // The daemon may already be gone: the reading failed; the run still completes.
      changes = { changesReadFailed: true };
    }
  }

  const complete = () =>
    postJson(
      new URL(`/v1/runs/${encodeURIComponent(input.runId)}`, input.config.apiBaseUrl),
      "PATCH",
      {
        ownerUserId: input.ownerUserId,
        status: "completed",
        // An SSH connection's run has no one exit code (it may carry many shells and commands,
        // or end by a signal): none is claimed.
        ...changes,
      },
      input.config.gatewayToken,
    );
  // A run left "running" holds a place in its owner's active runs until its workspace stops, so a
  // call the control plane did not take (it was restarting, or did not answer) is made again. One
  // it refused (4xx) would be refused again.
  const delays = [...COMPLETE_RETRY_DELAYS_MS];
  for (;;) {
    const outcome = await complete().then(
      (completed) =>
        completed.ok
          ? undefined
          : {
              retry: completed.status >= 500,
              failure: `markCompleted responded ${String(completed.status)}`,
            },
      (error: unknown) => ({
        retry: true,
        failure: error instanceof Error ? error.message : String(error),
      }),
    );
    if (outcome === undefined) return;
    const delay = outcome.retry ? delays.shift() : undefined;
    if (delay === undefined) {
      console.error("[ssh-gateway] failed to finalize interactive run", {
        runId: input.runId,
        error: outcome.failure,
      });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
};
