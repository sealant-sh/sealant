/**
 * A workspace's Docker service: the rootless Docker-in-Docker sidecar on its own network.
 */

import { safeCommandTail } from "../../images/boat/command-diagnostics.js";
import { dockerMemoryArgs } from "../docker-memory-limits.js";
import { dockerdRegistryMirrorArgs } from "../docker-registry-mirrors.js";
import { delay } from "./cli.js";
import { READINESS_POLL_INTERVAL_MS } from "./config.js";
import {
  type ContainerState,
  type DockerContainerAcquisition,
  inspectContainerByName,
  inspectContainerState,
  isContainerNameAbsent,
  readContainerLogs,
  removeContainerDefinitively,
  runOrAdoptContainer,
} from "./containers.js";
import type { DockerAdapterContext } from "./context.js";
import { createAdapterError, isNoSuchContainerError } from "./errors.js";
import { guardNetworkForRecovery } from "./guard.js";
import { memoryLimits, reversePathNetworkArgs } from "./host.js";
import { joinRegistryMirrorNetwork, leaveRegistryMirrorNetwork } from "./networks.js";

/**
 * Wait for a container's readiness and its metadata guard together, and report the readiness
 * failure first: a container that exited early also fails its guard ("cannot join network of a
 * non-running container"), and its exit code and logs say more.
 */
export const readyThenGuarded = async (
  ready: Promise<void>,
  guarded: Promise<void>,
): Promise<void> => {
  const [readiness, guard] = await Promise.allSettled([ready, guarded]);
  if (readiness.status === "rejected") throw readiness.reason;
  if (guard.status === "rejected") throw guard.reason;
};

export interface DockerServiceProvision {
  readonly networkName: string;
  readonly serviceName: string;
  readonly createdNetworkId: string | undefined;
  readonly acquisition: DockerContainerAcquisition;
}

/** How many of an ended Docker service's last log lines its error carries. */
const ENDED_SERVICE_LOG_LINES = 20;

/**
 * Why a Docker service whose daemon did not answer will never answer: its container exited (its
 * exit code, Docker's own error and the last lines of its log, redacted and bounded) or is gone.
 * `undefined` while it still runs, or when Docker cannot say. Read before the launch's cleanup
 * removes the container: an exited service stays until then (it is created `--rm` only under
 * `autoRemove`, where it is reported gone).
 */
const endedDockerService = async (
  ctx: DockerAdapterContext,
  containerId: string,
): Promise<string | undefined> => {
  let state: ContainerState;
  try {
    state = await inspectContainerState(ctx, containerId);
  } catch (error) {
    return isNoSuchContainerError(error) ? "its container is gone" : undefined;
  }
  if (state.status === "removing") return "its container is gone";
  if (state.status !== "exited" && state.status !== "dead") return undefined;
  const logs = await readContainerLogs(ctx, containerId, ENDED_SERVICE_LOG_LINES);
  const tail =
    logs === undefined
      ? ""
      : safeCommandTail(logs).trim().split("\n").slice(-ENDED_SERVICE_LOG_LINES).join("\n");
  const dockerError = safeCommandTail(state.error).trim();
  return `its container exited (exit code ${state.exitCode}${
    dockerError.length > 0 ? `, error: ${dockerError}` : ""
  })${tail.length > 0 ? `. Last log lines:\n${tail}` : "."}`;
};

/**
 * Wait for the Docker service's daemon to answer. A failed probe checks the container: one that
 * exited or is gone fails the wait at once, with why, instead of polling to the deadline.
 */
export const awaitDockerServiceReady = async (
  ctx: DockerAdapterContext,
  containerId: string,
  serviceName: string,
): Promise<void> => {
  const deadline = Date.now() + ctx.readinessTimeoutMs;
  for (;;) {
    try {
      await ctx.commandRunner("docker", [
        "exec",
        containerId,
        "docker",
        "-H",
        "tcp://127.0.0.1:2375",
        "info",
      ]);
      return;
    } catch (error) {
      const ended = await endedDockerService(ctx, containerId);
      if (ended !== undefined) {
        throw createAdapterError(
          "adapter-unavailable",
          `Workspace Docker service '${serviceName}' did not become ready: ${ended}`,
        );
      }
      if (Date.now() > deadline) {
        const message = error instanceof Error ? error.message : "Docker daemon unavailable.";
        throw createAdapterError(
          "adapter-unavailable",
          `Workspace Docker service '${serviceName}' did not become ready: ${message}`,
        );
      }
      await delay(READINESS_POLL_INTERVAL_MS);
    }
  }
};

/**
 * Bring back the Docker sidecar `parkRetained` stopped, before a recovery starts the workspace
 * container (e2e 6): the container's daemon is configured for it (`DOCKER_HOST`), and a
 * recovery started without it never completes — sealantd counts the unreachable workspace
 * Docker daemon as a writer still there (`processes-remain`) on every FINAL. A stopped sidecar
 * is started again; one the park removed (created `--rm`) is created again while its network
 * says the workspace had one. Answers whether it started one (`false`: running already, or the
 * workspace runs no Docker service).
 */
export const unparkDockerService = async (
  ctx: DockerAdapterContext,
  reference: string,
): Promise<boolean> => {
  const serviceName = `${reference}-docker`;
  const service = await inspectContainerByName(ctx, serviceName);
  if (service?.running === true) {
    return false;
  }
  if (service !== undefined) {
    // A mirror container recreated since the park is no longer on the network.
    await joinRegistryMirrorNetwork(ctx, `${reference}-network`);
    await ctx.commandRunner("docker", ["start", service.id]);
    // A started container has a new network namespace, without the launch's routes.
    await Promise.all([
      guardNetworkForRecovery(ctx, service.id, serviceName),
      awaitDockerServiceReady(ctx, service.id, serviceName),
    ]);
    return true;
  }
  const hasNetwork = await ctx
    .commandRunner("docker", ["network", "inspect", `${reference}-network`])
    .then(
      () => true,
      () => false,
    );
  if (!hasNetwork) {
    return false;
  }
  await provisionDockerService(ctx, reference, (id, name) =>
    guardNetworkForRecovery(ctx, id, name),
  );
  return true;
};

/**
 * Run the workspace's Docker service on its own network. `guard` runs beside the daemon's
 * readiness wait, before the workspace container that drives the daemon exists: the service's
 * nested containers reach the network through the service's own namespace.
 *
 * `joins` is a network the service also joins under the `docker` alias (a proxy-backed
 * workspace's isolated network). It joins before the guard runs, so the guard reads it as one of
 * the service's own networks and leaves it open: joined after, its subnet would sit inside a
 * `prohibit` route, and Docker refuses to connect a network a route overlaps.
 */
export const provisionDockerService = async (
  ctx: DockerAdapterContext,
  containerName: string,
  guard: (containerId: string, name: string) => Promise<void>,
  joins?: string,
): Promise<DockerServiceProvision> => {
  const networkName = `${containerName}-network`;
  const serviceName = `${containerName}-docker`;
  const memory = await memoryLimits(ctx);
  let createdNetworkId: string | undefined;
  try {
    const result = await ctx.commandRunner("docker", ["network", "create", networkName]);
    createdNetworkId = result.stdout.trim() || undefined;
  } catch (error) {
    try {
      await ctx.commandRunner("docker", ["network", "inspect", networkName]);
    } catch {
      throw error;
    }
  }

  const args = [
    "run",
    "-d",
    "--privileged",
    "--name",
    serviceName,
    // Its guard refuses its network's gateway too: it answers that gateway's ARP or its pulls
    // stall (`reversePathFilterOffArgs`).
    ...(await reversePathNetworkArgs(ctx, [networkName])),
    "--network-alias",
    "docker",
    "-e",
    "DOCKER_TLS_CERTDIR=",
    "--label",
    `sealant.workspace=${containerName}`,
    ...(ctx.memoryPolicy === undefined ? [] : dockerMemoryArgs(memory.service)),
    ctx.dockerServiceImage,
    "--tls=false",
    ...dockerdRegistryMirrorArgs(ctx.registryMirrors),
  ];
  if (ctx.autoRemove) {
    args.splice(2, 0, "--rm");
  }

  let acquisition: DockerContainerAcquisition | undefined;
  try {
    // Before the daemon starts, so its first pull already resolves the mirror.
    await joinRegistryMirrorNetwork(ctx, networkName);
    acquisition = await runOrAdoptContainer(ctx, args, serviceName);
    if (joins !== undefined) {
      await ctx
        .commandRunner("docker", [
          "network",
          "connect",
          "--alias",
          "docker",
          joins,
          acquisition.containerId,
        ])
        .catch((error: unknown) => {
          // An adopted service already joined it.
          if (
            !/already exists|already attached/i.test(
              error instanceof Error ? error.message : String(error),
            )
          ) {
            throw error;
          }
        });
    }
    await readyThenGuarded(
      awaitDockerServiceReady(ctx, acquisition.containerId, serviceName),
      guard(acquisition.containerId, serviceName),
    );
    return { networkName, serviceName, createdNetworkId, acquisition };
  } catch (error) {
    try {
      if (acquisition === undefined) {
        if (createdNetworkId !== undefined && (await isContainerNameAbsent(ctx, serviceName))) {
          await leaveRegistryMirrorNetwork(ctx, createdNetworkId);
          await ctx.commandRunner("docker", ["network", "rm", createdNetworkId]);
        }
      } else {
        await removeOwnedDockerService(ctx, {
          networkName,
          serviceName,
          createdNetworkId,
          acquisition,
        });
      }
    } catch {
      // Cleanup is best effort. Keep the launch error and leak resources when Docker cannot prove
      // safe removal; replacing the original error would hide the failed acquisition.
    }
    throw error;
  }
};

export const removeOwnedDockerService = async (
  ctx: DockerAdapterContext,
  provision: DockerServiceProvision,
): Promise<void> => {
  if (provision.acquisition.adopted) return;
  const serviceGone = await removeContainerDefinitively(ctx, provision.acquisition.containerId);
  if (!serviceGone || !(await isContainerNameAbsent(ctx, provision.serviceName))) return;
  if (provision.createdNetworkId !== undefined) {
    // Docker refuses removal while endpoints remain attached. Never resolve a reusable name here.
    await leaveRegistryMirrorNetwork(ctx, provision.createdNetworkId);
    await ctx.commandRunner("docker", ["network", "rm", provision.createdNetworkId]);
  }
};

export const removeOwnedDockerServiceBestEffort = async (
  ctx: DockerAdapterContext,
  provision: DockerServiceProvision,
): Promise<void> => {
  try {
    await removeOwnedDockerService(ctx, provision);
  } catch {
    return;
  }
};
