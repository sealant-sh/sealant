/**
 * Strict Docker volume mode: the volume mounts of a launch, checked before anything starts.
 */

import { join as joinPath } from "node:path";

import {
  type ResolvedDockerVolumeMount,
  assertDockerVolumeSourceDirectories,
  dockerVolumeMountArgs,
  prepareDockerControlDirectory,
  resolveDockerVolumeMount,
  resolveDockerVolumeMounts,
} from "../docker-volume-mounts.js";
import { type RuntimeMountIntent, collectMountIntents } from "../mount-intent.js";
import type { RuntimeAdapterLaunchInput } from "../runtime-adapter.js";
import { MINIMUM_VOLUME_API_VERSION } from "./config.js";
import type { DockerAdapterContext } from "./context.js";
import { createAdapterError } from "./errors.js";

export interface DockerVolumeLaunchMountPlan {
  readonly mountArgsForIntent: (intent: RuntimeMountIntent) => readonly string[];
  readonly controlSocketMountArgs: readonly string[];
}

/** Whether a Docker API version (`1.45`) is at least `MINIMUM_VOLUME_API_VERSION`. */
const supportsMinimum = (version: string | undefined): boolean => {
  if (version === undefined) return false;
  const match = /^(\d+)\.(\d+)$/.exec(version);
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return (
    major > MINIMUM_VOLUME_API_VERSION.major ||
    (major === MINIMUM_VOLUME_API_VERSION.major && minor >= MINIMUM_VOLUME_API_VERSION.minor)
  );
};

export const assertDockerVolumeSupport = async (ctx: DockerAdapterContext): Promise<void> => {
  const result = await ctx.commandRunner("docker", [
    "version",
    "--format",
    "{{.Client.APIVersion}}|{{.Server.APIVersion}}",
  ]);
  const [clientVersion, serverVersion] = result.stdout.trim().split("|");
  if (!supportsMinimum(clientVersion) || !supportsMinimum(serverVersion)) {
    throw createAdapterError(
      "adapter-unavailable",
      `Strict Docker volume mounts require Docker client and server API >= 1.45 (reported client ${clientVersion ?? "unknown"}, server ${serverVersion ?? "unknown"}).`,
    );
  }
};

export const assertDockerVolumesExist = async (
  ctx: DockerAdapterContext,
  mounts: readonly ResolvedDockerVolumeMount[],
): Promise<void> => {
  const volumeNames = new Set(mounts.map((mount) => mount.mapping.volumeName));
  for (const volumeName of volumeNames) {
    try {
      await ctx.commandRunner("docker", ["volume", "inspect", volumeName]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw createAdapterError(
        "adapter-unavailable",
        `Required Docker volume '${volumeName}' is unavailable; deployment must create and mount it before worker startup: ${message}`,
      );
    }
  }
};

export const prepareVolumeLaunchMounts = async (
  ctx: DockerAdapterContext,
  input: RuntimeAdapterLaunchInput,
  containerName: string,
  scope: string,
  mode: number,
): Promise<DockerVolumeLaunchMountPlan | undefined> => {
  const mappings = ctx.volumeMappings;
  if (mappings === undefined) return undefined;
  const controlSocketHostDir = ctx.controlSocketHostDir;
  if (controlSocketHostDir === undefined) {
    throw createAdapterError(
      "adapter-unavailable",
      "Strict Docker volume mode has no configured control socket directory.",
    );
  }
  const mountArgsForIntent = (intent: RuntimeMountIntent): readonly string[] =>
    dockerVolumeMountArgs(resolveDockerVolumeMount(intent, mappings));
  const nonControlMounts = resolveDockerVolumeMounts({
    intents: collectMountIntents(input),
    mappings,
    allowedStoreRoots: ctx.allowedStoreRoots,
  });
  const controlSocketIntent: RuntimeMountIntent = {
    sourcePath: joinPath(controlSocketHostDir, scope),
    mountPath: "/run/sealant",
    readOnly: false,
    purpose: "launch-material",
  };
  const controlSocketMount = resolveDockerVolumeMount(controlSocketIntent, mappings);
  const controlSocketMountArgs = dockerVolumeMountArgs(controlSocketMount);

  // Resolve every mapping first, then validate caller-owned sources and Docker capabilities.
  // Creating the one adapter-owned directory is the final acquisition step.
  await assertDockerVolumeSourceDirectories(nonControlMounts);
  await assertDockerVolumeSupport(ctx);
  await assertDockerVolumesExist(ctx, [...nonControlMounts, controlSocketMount]);
  // Retain deterministic control directories, including after partial preparation failures.
  // A retry can reuse the directory at any time; no Docker inspect can make online deletion safe.
  await prepareDockerControlDirectory({
    controlRoot: controlSocketHostDir,
    directoryName: scope,
    containerNamePrefix: ctx.containerNamePrefix,
    callerNamed: scope !== containerName,
    mode,
  });
  return { mountArgsForIntent, controlSocketMountArgs };
};
