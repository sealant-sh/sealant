/**
 * `workspace.execSync()`: one command run in the request (`POST /v1/workspaces/:id/exec-sync`),
 * answered once its run settled with its exit code and bounded output. One HTTP call, where
 * `exec()` queues the run, waits on it, then reads its record.
 */
import { execWorkspaceSyncAsUserOp, execWorkspaceSyncOp } from "../effect/operations.js";
import type { CallerTrace } from "../effect/trace.js";
import { SealantError } from "../errors.js";
import type { WorkspaceExecOptions, WorkspaceExecSyncResult } from "../types.js";
import type { SdkContext } from "./context.js";
import { makeRun } from "./run.js";

export const execWorkspaceSync = async (
  ctx: SdkContext,
  workspaceId: string,
  argv: readonly string[],
  options: WorkspaceExecOptions | undefined,
  trace: CallerTrace | undefined,
): Promise<WorkspaceExecSyncResult> => {
  const [executable, ...args] = argv;
  if (executable === undefined || executable.length === 0) {
    throw new SealantError("execSync requires argv with at least the executable.", {
      code: "invalid_argv",
    });
  }
  const request = {
    ownerUserId: ctx.config.hostLocal.ownerUserId,
    commands: [{ executable, args, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) }],
  };
  // As a user: its own route, so a control plane that cannot run one answers 404, never runs it
  // as the workspace's own user.
  const answered = await ctx.runtime.run(
    options?.user === undefined
      ? execWorkspaceSyncOp(workspaceId, request)
      : execWorkspaceSyncAsUserOp(workspaceId, { ...request, user: options.user }),
    trace,
  );
  const { run } = answered;
  // As for `exec()`: a run that did not complete means the exit code cannot be trusted.
  if (run.status !== "completed") {
    throw new SealantError(
      `Workspace exec run ${run.runId} did not complete: ${run.errorMessage ?? `it is ${run.status}`}`,
      { code: "exec_failed" },
    );
  }
  const result = answered.results[0];
  return {
    exitCode: result?.exitCode ?? null,
    stdout: result?.stdout ?? "",
    stderr: result?.stderr ?? "",
    truncated: result?.truncated ?? false,
    run: makeRun(ctx, { wire: run }),
  };
};
