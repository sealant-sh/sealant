/**
 * Docker networks by name, and the registry mirror container joining and leaving them.
 */

import { registryMirrorHostNames } from "../docker-registry-mirrors.js";
import type { DockerAdapterContext } from "./context.js";
import { createAdapterError, isNoSuchNetworkError } from "./errors.js";

/**
 * A network by name: its id, `absent` (Docker knows none by that name, or answered the
 * inspection with none), or `unknown` (the daemon failed to say). Unknown is never taken for
 * absent.
 */
export const lookupNetwork = async (
  ctx: DockerAdapterContext,
  name: string,
): Promise<{ id: string } | "absent" | "unknown"> => {
  try {
    const result = await ctx.commandRunner("docker", [
      "network",
      "inspect",
      "--format",
      "{{.Id}}",
      name,
    ]);
    const id = result.stdout.trim();
    return id.length === 0 ? "absent" : { id };
  } catch (error) {
    return isNoSuchNetworkError(error) ? "absent" : "unknown";
  }
};

/**
 * Connect the registry mirror container to a workspace's Docker service network, under each
 * mirror's host name, so the daemon on that network resolves its mirrors. Best effort: a mirror
 * container that is missing, or already on the network, changes nothing, and a daemon that
 * cannot reach its mirror pulls from Docker Hub.
 */
export const joinRegistryMirrorNetwork = async (
  ctx: DockerAdapterContext,
  network: string,
): Promise<void> => {
  if (ctx.registryMirrorContainer === undefined) return;
  try {
    await ctx.commandRunner("docker", [
      "network",
      "connect",
      ...registryMirrorHostNames(ctx.registryMirrors).flatMap((host) => ["--alias", host]),
      network,
      ctx.registryMirrorContainer,
    ]);
  } catch {
    return;
  }
};

/**
 * Disconnect the registry mirror container from a network about to be removed: Docker refuses to
 * remove a network with an endpoint still attached. Best effort: a container that is not on the
 * network, or not there at all, leaves the removal to say what Docker answered.
 */
export const leaveRegistryMirrorNetwork = async (
  ctx: DockerAdapterContext,
  network: string,
): Promise<void> => {
  if (ctx.registryMirrorContainer === undefined) return;
  try {
    await ctx.commandRunner("docker", [
      "network",
      "disconnect",
      "--force",
      network,
      ctx.registryMirrorContainer,
    ]);
  } catch {
    return;
  }
};

/**
 * `docker network rm`: a network Docker no longer knows counts as removed; any other failure
 * surfaces, so a network the daemon still has (an endpoint still attached) is never left behind
 * a stop reported done.
 */
export const removeNetworkDefinitively = async (
  ctx: DockerAdapterContext,
  networkId: string,
  name: string,
): Promise<void> => {
  await leaveRegistryMirrorNetwork(ctx, networkId);
  try {
    await ctx.commandRunner("docker", ["network", "rm", networkId]);
  } catch (error) {
    if (isNoSuchNetworkError(error)) return;
    const message = error instanceof Error ? error.message : "Unknown docker network rm error.";
    throw createAdapterError(
      "adapter-unavailable",
      `Failed to remove the network '${name}' of a removed workspace container: ${message}`,
    );
  }
};
