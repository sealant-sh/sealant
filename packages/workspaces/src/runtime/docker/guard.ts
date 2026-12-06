/**
 * The network guard: routes that refuse the cloud metadata address (and, with per-workspace egress, every
 * private address) in a container's network namespace, and the gate that holds the workspace until they are in.
 */

import { type Cidr, formatCidr } from "../cidr.js";
import {
  NETWORK_GATE_MARKER,
  attachedNetworks,
  imageCommand,
  metadataDnsServer,
  networkGateArgs,
  prohibitRouteScript,
  prohibitedEgress,
} from "../docker-egress.js";
import {
  NETWORK_GUARD_PULL_TIMEOUT_MS,
  NETWORK_GUARD_REMEDY,
  NETWORK_GUARD_TIMEOUT_MS,
} from "./config.js";
import type { DockerAdapterContext } from "./context.js";
import { createAdapterError, isNoSuchImageError } from "./errors.js";
import { detectedHostAddresses, readNamespaceDnsServers } from "./host.js";
import type { DockerCommandResult, DockerWorkspaceEgressOptions } from "./types.js";

/**
 * Refuses the cloud instance metadata address in the network namespace it runs in: a `prohibit`
 * route to 169.254.169.254 and to AWS's IPv6 fd00:ec2::254, so a connection fails at once
 * (EACCES) instead of hanging. `replace` makes it idempotent. A kernel without IPv6 has no
 * `/proc/net/if_inet6` and no IPv6 route to refuse.
 */
export const CLOUD_METADATA_GUARD_SCRIPT = [
  "set -e",
  "ip -4 route replace prohibit 169.254.169.254/32",
  "if [ -e /proc/net/if_inet6 ]; then ip -6 route replace prohibit fd00:ec2::254/128; fi",
].join("\n");

/**
 * `docker run` of the guard image in a container's network namespace (`CLOUD_METADATA_GUARD_SCRIPT`),
 * with `NET_ADMIN` that the container itself never holds. Always runc: the route goes into the
 * namespace the kernel routes for.
 */
export const cloudMetadataGuardArgv = (container: string, image: string): Array<string> =>
  networkGuardArgv(container, image, CLOUD_METADATA_GUARD_SCRIPT);

/**
 * `docker run` of the guard image in a container's network namespace with `script`, holding the
 * `NET_ADMIN` the container itself never does. Always runc: the routes go into the namespace the
 * kernel routes for.
 */
export const networkGuardArgv = (
  container: string,
  image: string,
  script: string,
): Array<string> => [
  "run",
  "--rm",
  "--runtime",
  "runc",
  "--network",
  `container:${container}`,
  "--cap-drop",
  "ALL",
  "--cap-add",
  "NET_ADMIN",
  "--user",
  "0",
  "--entrypoint",
  "sh",
  image,
  "-c",
  script,
];

/**
 * The network guard for one container (`networkGuardArgv`), run beside its readiness wait. The
 * guard image joins the namespace with `NET_ADMIN`, which the container itself never holds:
 * Docker grants a workspace no `NET_ADMIN`, so neither its root nor a per-person user can delete
 * a route, and the rootless Docker service's own containers (privileged ones included) run in
 * rootlesskit's namespace, below this one. A guard that fails throws.
 *
 * Without per-workspace egress it refuses the cloud metadata address only, and not at all for a
 * blueprint that opened it. With it, every private, metadata and host address `prohibitedEgress`
 * lists, less what the operator and the blueprint opened.
 */
export const guardNetwork = async (
  ctx: DockerAdapterContext,
  containerId: string,
  name: string,
  cloudMetadataReachable: boolean,
): Promise<void> => {
  if (ctx.egress === undefined) {
    if (cloudMetadataReachable) return;
    await runNetworkGuard(
      ctx,
      cloudMetadataGuardArgv(containerId, ctx.networkGuardImage),
      `Could not refuse the cloud metadata address in '${name}'`,
    );
    return;
  }
  const failure = `Could not refuse private addresses in '${name}'`;
  let script: string;
  try {
    script = await egressGuardScript(ctx, ctx.egress, containerId, cloudMetadataReachable);
  } catch (error) {
    throw createAdapterError(
      "adapter-unavailable",
      `${failure}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await runNetworkGuard(ctx, networkGuardArgv(containerId, ctx.networkGuardImage, script), failure);
};

export const runNetworkGuard = async (
  ctx: DockerAdapterContext,
  argv: Array<string>,
  failure: string,
): Promise<void> => {
  try {
    await ctx.commandRunner("docker", argv, { timeoutMs: NETWORK_GUARD_TIMEOUT_MS });
  } catch (error) {
    const timedOut =
      typeof error === "object" && error !== null && "killed" in error && error.killed === true;
    const message = timedOut
      ? `the guard did not finish within ${String(NETWORK_GUARD_TIMEOUT_MS / 1000)} s`
      : error instanceof Error
        ? error.message
        : String(error);
    throw createAdapterError(
      "adapter-unavailable",
      `${failure} with the guard image '${ctx.networkGuardImage}': ${message}. ${NETWORK_GUARD_REMEDY}`,
    );
  }
};

/**
 * The extended guard's script for one running container: read its own networks (never covered)
 * and their gateways (always refused), Docker's namespace DNS servers (forwarded from inside this
 * namespace, so they stay open) and the host's public addresses, then `prohibitedEgress`. Anything
 * that cannot be read throws: the guard fails closed rather than run with a hole or without a
 * block. The launch measured the DNS servers and the host before the container started
 * (`prepareEgressFacts`), so this normally reads them from the cache.
 */
export const egressGuardScript = async (
  ctx: DockerAdapterContext,
  egress: DockerWorkspaceEgressOptions,
  containerId: string,
  cloudMetadataReachable: boolean,
): Promise<string> => {
  const inspected = await ctx.commandRunner("docker", [
    "inspect",
    "--format",
    "{{json .NetworkSettings.Networks}}",
    containerId,
  ]);
  const networks = attachedNetworks(inspected.stdout);
  const measureOn = networks.names.find((network) => network !== "bridge" && network !== "host");
  if (measureOn === undefined) {
    throw new Error("the container is on no user-defined network to measure its DNS servers on");
  }
  const facts = await prepareEgressFacts(ctx, egress, measureOn, cloudMetadataReachable);
  return prohibitRouteScript(
    prohibitedEgress({
      allowed: egress.policy.allowed,
      hostPublic: facts.hostPublic,
      ownSubnets: networks.subnets,
      gateways: networks.gateways,
      dnsServers: facts.dnsServers,
      cloudMetadata: cloudMetadataReachable,
    }),
  );
};

/**
 * What the guard needs to know beyond the container itself, measured on `network`: Docker's
 * namespace DNS servers and the host's public addresses. Throws, before anything starts when a
 * launch calls it first, on a DNS server that is a metadata address the workspace did not open:
 * Docker would forward its lookups there from inside the workspace, and a route cannot open port
 * 53 alone.
 */
export const prepareEgressFacts = async (
  ctx: DockerAdapterContext,
  egress: DockerWorkspaceEgressOptions,
  network: string,
  cloudMetadataReachable: boolean,
): Promise<{
  readonly dnsServers: ReadonlyArray<Cidr>;
  readonly hostPublic: ReadonlyArray<Cidr>;
}> => {
  const [dnsServers, detected] = await Promise.all([
    readNamespaceDnsServers(ctx, network),
    egress.policy.hostPublic.detect ? detectedHostAddresses(ctx) : Promise.resolve([]),
  ]);
  const metadataServer = cloudMetadataReachable ? undefined : metadataDnsServer(dnsServers);
  if (metadataServer !== undefined) {
    throw createAdapterError(
      "adapter-unavailable",
      `Docker's DNS on this host forwards workspace lookups to ${formatCidr(metadataServer)}, a cloud metadata address, from inside the workspace. A workspace cannot reach it without reaching the metadata service. Set a resolver that is not a metadata address in the Docker daemon's configuration ("dns" in /etc/docker/daemon.json, such as the VPC resolver's other address or a public resolver) and restart Docker.`,
    );
  }
  return { dnsServers, hostPublic: [...egress.policy.hostPublic.listed, ...detected] };
};

/**
 * The command `image` runs, put behind the network gate (`networkGateArgs`): the launch's
 * `--entrypoint` and the arguments after the image.
 */
export const gatedCommand = async (
  ctx: DockerAdapterContext,
  image: string,
  gateArgs: typeof networkGateArgs = networkGateArgs,
): Promise<ReturnType<typeof networkGateArgs>> => {
  const inspect = () =>
    ctx.commandRunner("docker", [
      "image",
      "inspect",
      "--format",
      "{{json .Config.Entrypoint}}\t{{json .Config.Cmd}}",
      image,
    ]);
  let inspected: DockerCommandResult;
  try {
    try {
      inspected = await inspect();
    } catch (error) {
      // Not on this host yet (a cold host, or pruned since it was built): `docker run` would
      // pull it, so pull it here first and read it again.
      if (!isNoSuchImageError(error)) throw error;
      await ctx.commandRunner("docker", ["pull", "-q", image]);
      inspected = await inspect();
    }
    return gateArgs(imageCommand(inspected.stdout));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw createAdapterError(
      "adapter-unavailable",
      `Could not read the command of the workspace image '${image}' to start it behind the network gate: ${message}`,
    );
  }
};

export const releaseNetworkGate = async (
  ctx: DockerAdapterContext,
  containerId: string,
): Promise<void> => {
  await ctx.commandRunner("docker", [
    "exec",
    containerId,
    "sh",
    "-c",
    `: > ${NETWORK_GATE_MARKER}`,
  ]);
};

/**
 * The guard for a recovery's start, as for a launch that left the metadata address closed (the
 * blueprint is not known here). A recovered container runs no harness and admits no work, so a
 * guard that fails leaves the save to go on rather than lose the work it holds.
 */
export const guardNetworkForRecovery = async (
  ctx: DockerAdapterContext,
  containerId: string,
  name: string,
): Promise<void> => {
  // Behind the gate, a guard that fails keeps it shut: the error goes up and the recovery
  // ends with the container halted, never running unguarded.
  if (ctx.egress !== undefined) {
    await guardNetwork(ctx, containerId, name, false);
    return;
  }
  await guardNetwork(ctx, containerId, name, false).catch((error: unknown) => {
    const guard = ctx.egress === undefined ? "Cloud metadata guard" : "Egress guard";
    console.warn(`${guard} failed on a recovery start; the container runs without it`, {
      container: name,
      error: error instanceof Error ? error.message : String(error),
    });
  });
};

/**
 * Make the guard image local before any launch needs it: the worker calls this at startup, so a
 * Docker host that cannot pull it says so in the worker's log, not at the first session. Throws,
 * with the remedy, when the image is neither local nor pullable.
 */
export const prepareNetworkGuard = async (
  ctx: DockerAdapterContext,
): Promise<{
  readonly image: string;
  readonly pulled: boolean;
}> => {
  const image = ctx.networkGuardImage;
  const present = await ctx
    .commandRunner("docker", ["image", "inspect", "--format", "{{.Id}}", image])
    .then(
      () => true,
      () => false,
    );
  if (present) return { image, pulled: false };
  try {
    await ctx.commandRunner("docker", ["pull", "-q", image], {
      timeoutMs: NETWORK_GUARD_PULL_TIMEOUT_MS,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw createAdapterError(
      "adapter-unavailable",
      `The cloud metadata guard image '${image}' could not be pulled: ${message}. Every Docker launch that does not opt in fails until it can. ${NETWORK_GUARD_REMEDY}`,
    );
  }
  return { image, pulled: true };
};
