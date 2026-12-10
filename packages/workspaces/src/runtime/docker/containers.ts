/**
 * One container at a time: inspecting, adopting, removing and writing into it.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";

import {
  buildCredentialFilesWriteCommand,
  credentialFilesWriteFailure,
} from "../credential-files.js";
import type { CredentialFileInjection } from "../runtime-adapter.js";
import { delay } from "./cli.js";
import {
  CONCURRENT_REMOVAL_POLL_MS,
  RECOVERY_MARKER_NAME,
  STOP_GRACE_LABEL,
  positiveSeconds,
} from "./config.js";
import type { DockerAdapterContext } from "./context.js";
import { createAdapterError, isNoSuchContainerError, isRecord } from "./errors.js";

export interface DockerContainerAcquisition {
  readonly containerId: string;
  readonly adopted: boolean;
}

/**
 * A launch found an ENDED container of the same run under its name and was told to keep ended
 * ones (a capture workspace: that disk may hold the newest work). Nothing was removed.
 */
export class DockerEndedContainerFound extends Error {
  public override readonly name = "DockerEndedContainerFound";

  public constructor(
    public readonly containerId: string,
    containerName: string,
  ) {
    super(
      `A stopped container of this run ('${containerName}', ${containerId}) still holds its disk; it is kept, not replaced, until its captures are confirmed saved or recovered.`,
    );
  }
}

export const isContainerNameAbsent = async (
  ctx: DockerAdapterContext,
  containerName: string,
): Promise<boolean> => {
  try {
    const result = await ctx.commandRunner("docker", [
      "inspect",
      "--format",
      "{{.Id}}",
      containerName,
    ]);
    if (result.stdout.trim().length > 0) return false;
  } catch (error) {
    if (isNoSuchContainerError(error)) return true;
  }

  // An empty or failed inspect is inconclusive. A successful exact-name listing provides a second,
  // structural absence check without treating daemon failures as "not found".
  try {
    const result = await ctx.commandRunner("docker", [
      "container",
      "ls",
      "--all",
      "--filter",
      `name=^/${containerName}$`,
      "--format",
      "{{.ID}}",
    ]);
    return result.stdout.trim().length === 0;
  } catch {
    return false;
  }
};

/** A container's state as `docker inspect` reports it. */
export interface ContainerState {
  status: string;
  running: boolean;
  exitCode: number;
  error: string;
}

export const inspectContainerState = async (
  ctx: DockerAdapterContext,
  containerId: string,
): Promise<ContainerState> => {
  const result = await ctx.commandRunner("docker", [
    "inspect",
    "--format",
    "{{json .State}}",
    containerId,
  ]);

  const rawState = result.stdout.trim();
  if (rawState.length === 0) {
    throw createAdapterError(
      "adapter-unavailable",
      `Docker inspect did not return container state for '${containerId}'.`,
    );
  }

  let parsedState: unknown;
  try {
    parsedState = JSON.parse(rawState);
  } catch {
    throw createAdapterError(
      "adapter-unavailable",
      `Docker inspect returned unparseable state for '${containerId}'.`,
    );
  }

  const state = isRecord(parsedState) ? parsedState : {};
  const { Status: status, Running: running, ExitCode: exitCode, Error: error } = state;
  if (
    !isRecord(parsedState) ||
    typeof status !== "string" ||
    typeof running !== "boolean" ||
    typeof exitCode !== "number"
  ) {
    throw createAdapterError(
      "adapter-unavailable",
      `Docker inspect returned an unexpected state shape for '${containerId}'.`,
    );
  }

  return { status, running, exitCode, error: typeof error === "string" ? error : "" };
};

/**
 * The last `tail` lines of each of the container's output streams; `undefined` when both are empty
 * or Docker cannot read them.
 */
export const readContainerLogs = async (
  ctx: DockerAdapterContext,
  containerId: string,
  tail = 200,
): Promise<string | undefined> => {
  try {
    const result = await ctx.commandRunner("docker", ["logs", "--tail", String(tail), containerId]);
    const logs = [result.stdout, result.stderr]
      .filter((chunk) => chunk.trim().length > 0)
      .join("\n")
      .trim();
    return logs.length === 0 ? undefined : logs;
  } catch {
    return undefined;
  }
};

export const assertContainerRunning = async (
  ctx: DockerAdapterContext,
  containerId: string,
  containerName: string,
): Promise<void> => {
  const state = await inspectContainerState(ctx, containerId);
  if (!state.running) {
    const logs = await readContainerLogs(ctx, containerId);
    throw createAdapterError(
      "adapter-unavailable",
      `Docker container '${containerName}' exited immediately (status: ${state.status}, exitCode: ${state.exitCode}${
        state.error.length > 0 ? `, error: ${state.error}` : ""
      }).${logs === undefined ? "" : ` Logs:\n${logs}`}`,
    );
  }
};

/**
 * The grace the container was created to get on a planned stop, in seconds: its
 * `STOP_GRACE_LABEL`, else (a container created before the label) its StopTimeout; `undefined`
 * when neither is set or the container cannot be read.
 */
export const containerStopGrace = async (
  ctx: DockerAdapterContext,
  containerId: string,
): Promise<number | undefined> => {
  try {
    const result = await ctx.commandRunner("docker", [
      "inspect",
      "--format",
      `{{index .Config.Labels "${STOP_GRACE_LABEL}"}}|{{.Config.StopTimeout}}`,
      containerId,
    ]);
    const [label, stopTimeout] = result.stdout.trim().split("|");
    return positiveSeconds(label) ?? positiveSeconds(stopTimeout);
  } catch {
    return undefined;
  }
};

export const forceRemoveContainer = async (
  ctx: DockerAdapterContext,
  containerId: string,
): Promise<void> => {
  await ctx.commandRunner("docker", ["rm", "-f", "-v", containerId]).catch(() => undefined);
};

export const removeContainerDefinitively = async (
  ctx: DockerAdapterContext,
  containerId: string,
): Promise<boolean> => {
  try {
    await ctx.commandRunner("docker", ["rm", "-f", "-v", containerId]);
    return true;
  } catch (error) {
    if (isNoSuchContainerError(error)) return true;
    try {
      await inspectContainerState(ctx, containerId);
      return false;
    } catch (inspectError) {
      return isNoSuchContainerError(inspectError);
    }
  }
};

export const inspectContainerByName = async (
  ctx: DockerAdapterContext,
  containerName: string,
): Promise<{ id: string; running: boolean } | undefined> => {
  try {
    const result = await ctx.commandRunner("docker", [
      "inspect",
      "--format",
      "{{.Id}}\t{{.State.Running}}",
      containerName,
    ]);
    const [id, running] = result.stdout.trim().split("\t");
    if (id === undefined || id.length === 0 || (running !== "true" && running !== "false")) {
      return undefined;
    }
    return { id, running: running === "true" };
  } catch {
    return undefined;
  }
};

/**
 * `docker run` the container, or ADOPT an existing one bearing the same (deterministic, per-run)
 * name. A redelivered / reaper-republished / concurrent launch of the same run hits a `--name`
 * conflict; rather than spawn a duplicate — or fail and trip cleanup that clobbers the good runtime
 * row — we adopt the live container, or clear a dead one and retry the run exactly once. This makes
 * launch idempotent per run (#4) and is the safety net that lets Stage 2's reaper republish freely.
 */
export const runOrAdoptContainer = async (
  ctx: DockerAdapterContext,
  args: Array<string>,
  containerName: string,
  options: {
    /**
     * Never remove a stopped same-name container: throw `DockerEndedContainerFound` instead (a
     * capture workspace, whose ended container's disk may hold the only copy of work).
     */
    readonly keepEnded?: boolean;
  } = {},
): Promise<DockerContainerAcquisition> => {
  const runOnce = async (): Promise<DockerContainerAcquisition> => {
    const result = await ctx.commandRunner("docker", args);
    const containerId = result.stdout.trim();
    if (containerId.length === 0) {
      throw createAdapterError("adapter-unavailable", "Docker run did not return a container id.");
    }
    return { containerId, adopted: false };
  };
  try {
    return await runOnce();
  } catch (error) {
    // The most likely cause is a `--name` conflict from a prior launch of this run. If a container
    // with that name exists, adopt it (live) or clear it and retry once (dead). Otherwise re-raise.
    const existing = await inspectContainerByName(ctx, containerName);
    if (existing === undefined) {
      throw error;
    }
    if (existing.running) {
      return { containerId: existing.id, adopted: true };
    }
    if (options.keepEnded === true) {
      throw new DockerEndedContainerFound(existing.id, containerName);
    }
    await forceRemoveContainer(ctx, existing.id);
    return runOnce();
  }
};

export const readContainerName = async (
  ctx: DockerAdapterContext,
  containerId: string,
): Promise<string | undefined> => {
  try {
    const result = await ctx.commandRunner("docker", [
      "inspect",
      "--format",
      "{{.Name}}",
      containerId,
    ]);
    const name = result.stdout.trim().replace(/^\//, "");
    return name.length === 0 ? undefined : name;
  } catch {
    return undefined;
  }
};

export const awaitContainerGone = async (
  ctx: DockerAdapterContext,
  containerId: string,
  timeoutMs: number,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await inspectContainerState(ctx, containerId);
    } catch (error) {
      if (isNoSuchContainerError(error)) return true;
      return false;
    }
    if (Date.now() >= deadline) return false;
    await delay(CONCURRENT_REMOVAL_POLL_MS);
  }
};

export const writeRecoveryMarker = async (
  ctx: DockerAdapterContext,
  containerId: string,
): Promise<void> => {
  const directory = await mkdtemp(joinPath(tmpdir(), "sealant-recovery-"));
  try {
    const marker = joinPath(directory, RECOVERY_MARKER_NAME);
    await writeFile(marker, "recovery\n", { encoding: "utf8", mode: 0o644 });
    await ctx.commandRunner("docker", ["cp", marker, `${containerId}:/${RECOVERY_MARKER_NAME}`]);
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
};

/**
 * Write connected-account credential files into the running container (design doc §6). Content
 * is piped over stdin to `base64 -d` inside the container, so the secret bytes never appear in
 * argv, image layers, or `docker inspect`; `umask 077` + `chmod` keep them owner-only. The launch
 * owner removes a container created by this attempt after failure, but preserves an adopted
 * container because another successful launch may already own it.
 */
export const writeCredentialFiles = async (
  ctx: DockerAdapterContext,
  containerId: string,
  containerName: string,
  credentialFiles: readonly CredentialFileInjection[],
): Promise<void> => {
  if (credentialFiles.length === 0) return;
  try {
    const { script, stdin } = buildCredentialFilesWriteCommand(credentialFiles);
    // Keep each file's stderr beside its status line, so a refusal quotes only that file's error.
    await ctx.commandRunner(
      "docker",
      ["exec", "-i", containerId, "sh", "-c", `exec 2>&1\n${script}`],
      {
        input: stdin,
      },
    );
  } catch (error) {
    const output = isRecord(error) && typeof error.stdout === "string" ? error.stdout : "";
    const exitCode = isRecord(error) && typeof error.code === "number" ? error.code : undefined;
    const message = error instanceof Error ? error.message : "Unknown credential write error.";
    const failure = credentialFilesWriteFailure(credentialFiles, {
      output,
      exitCode,
      ...(exitCode === undefined ? { error: message } : {}),
    });
    throw createAdapterError(
      "credential-file-injection-failed",
      `Failed to write credential files into workspace container '${containerName}': ${failure ?? message}`,
    );
  }
};
