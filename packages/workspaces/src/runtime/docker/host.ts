/**
 * What the adapter reads of its Docker host, cached on the context: runtimes, engine version, memory,
 * isolated bridges, Docker's DNS servers and the host's public addresses.
 */

import { type Cidr, formatCidr } from "../cidr.js";
import {
  ENDPOINT_SYSCTLS_MIN_ENGINE,
  namespaceDnsServers,
  publicHostAddresses,
  reversePathFilterOffArgs,
} from "../docker-egress.js";
import { engineAtLeast, probeIsolatedGatewaySupport } from "../docker-isolated-network.js";
import {
  type DockerMemoryLimits,
  dockerMemoryPolicyNeedsHost,
  parseDockerHostMemory,
  resolveDockerMemoryLimits,
} from "../docker-memory-limits.js";
import { EGRESS_FACTS_TTL_MS, NETWORK_GUARD_TIMEOUT_MS } from "./config.js";
import type { DockerAdapterContext } from "./context.js";
import { createAdapterError } from "./errors.js";

export const assertRuntimeConfigured = async (
  ctx: DockerAdapterContext,
  runtime: "runc" | "runsc",
): Promise<void> => {
  const catalog = await ctx.runtimeCatalogLoader();
  const availableRuntimes = [...catalog.runtimes].toSorted((left, right) =>
    left.localeCompare(right),
  );

  if (catalog.runtimes.has(runtime)) {
    return;
  }

  if (runtime === "runc" && catalog.defaultRuntime === "runc") {
    return;
  }

  throw createAdapterError(
    "adapter-unavailable",
    `Docker runtime '${runtime}' is not configured on this host. Available runtimes: ${
      availableRuntimes.length === 0 ? "none reported" : availableRuntimes.join(", ")
    }`,
  );
};

/**
 * The egress proxy topology rests on internal bridges with no host-side gateway address. Proved
 * once per worker (`probeIsolatedGatewaySupport`), never assumed: an engine that cannot make one
 * fails the launch, since the workspace would otherwise reach the host past its proxy.
 */
export const assertIsolatedGatewaySupport = async (ctx: DockerAdapterContext): Promise<void> => {
  if (ctx.cache.isolatedGatewayProved) return;
  const verdict = await probeIsolatedGatewaySupport({
    run: ctx.commandRunner,
    image: ctx.networkGuardImage,
  });
  if (!verdict.supported) {
    throw createAdapterError(
      "adapter-unavailable",
      `This Docker host cannot isolate a workspace behind an egress proxy: ${verdict.reason}`,
    );
  }
  ctx.cache.isolatedGatewayProved = true;
};

/**
 * The `--network` arguments of a container its guard runs in. With per-workspace egress the
 * guard refuses each network's gateway, so the container is created with reverse-path filtering
 * off (`reversePathFilterOffArgs`) in the form this engine takes. An engine version that cannot
 * be read is taken as 27 or newer: an older engine ignores that form, where a newer one refuses
 * the other and fails the launch.
 */
export const reversePathNetworkArgs = async (
  ctx: DockerAdapterContext,
  networks: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
  if (ctx.egress === undefined) return networks.flatMap((network) => ["--network", network]);
  if (ctx.cache.engineVersionRead === undefined) {
    const read = await ctx
      .commandRunner("docker", ["version", "--format", "{{.Server.Version}}"])
      .catch(() => undefined);
    const version = read?.stdout.trim();
    if (version !== undefined && /^\d+\.\d+/.test(version)) ctx.cache.engineVersionRead = version;
  }
  const version = ctx.cache.engineVersionRead;
  return reversePathFilterOffArgs(
    networks,
    version === undefined || engineAtLeast(version, ENDPOINT_SYSCTLS_MIN_ENGINE),
  );
};

/**
 * The memory limits a launch runs with (`memory`): the policy, with `auto` resolved against the
 * Docker host's memory. The host is read once; a read that fails runs this launch with no limit
 * for an `auto` setting, says so in the log, and is tried again by the next launch.
 */
export const memoryLimits = async (ctx: DockerAdapterContext): Promise<DockerMemoryLimits> => {
  const policy = ctx.memoryPolicy;
  if (policy === undefined) return { workspace: undefined, service: undefined };
  if (ctx.cache.memoryLimitsResolved !== undefined) return ctx.cache.memoryLimitsResolved;
  if (!dockerMemoryPolicyNeedsHost(policy)) {
    ctx.cache.memoryLimitsResolved = resolveDockerMemoryLimits(policy, undefined);
    return ctx.cache.memoryLimitsResolved;
  }
  const hostBytes = await ctx
    .commandRunner("docker", ["info", "--format", "{{json .MemTotal}}"])
    .then(
      (result) => parseDockerHostMemory(result.stdout) ?? result.stdout.trim(),
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
  if (typeof hostBytes === "string") {
    console.warn("Docker host memory could not be read; auto memory limits wait for it", {
      answer: hostBytes,
    });
    return resolveDockerMemoryLimits(policy, undefined);
  }
  ctx.cache.memoryLimitsResolved = resolveDockerMemoryLimits(policy, hostBytes);
  return ctx.cache.memoryLimitsResolved;
};

/**
 * What every egress proxy on this host is told of it: the operator's private exceptions and the
 * host's own public addresses (listed, and detected when asked). Shared with the host-vm runtime,
 * whose proxies run on the same orchestrator.
 */
export const egressHostPolicy = async (
  ctx: DockerAdapterContext,
): Promise<{
  readonly operatorAllowedPrivateCidrs: readonly string[];
  readonly hostPublicIps: readonly string[];
}> => {
  const egress = ctx.egress;
  if (egress === undefined) {
    throw createAdapterError(
      "adapter-unavailable",
      "This Docker worker has no per-workspace egress, so it runs no egress proxy.",
    );
  }
  const detected = egress.policy.hostPublic.detect ? await detectedHostAddresses(ctx) : [];
  return {
    operatorAllowedPrivateCidrs: egress.policy.allowed.map(formatCidr),
    hostPublicIps: [...egress.policy.hostPublic.listed, ...detected].map(formatCidr),
  };
};

/**
 * The resolvers Docker's embedded DNS forwards to from a container's own namespace, read from a
 * fresh container's Docker-written `resolv.conf` on `network` (never a workspace's own copy, which
 * its root can edit). They follow the Docker host's resolver settings, so one reading serves
 * every network for a minute. A `resolv.conf` without Docker's `# ExtServers:` line (an engine
 * older than 25) throws: which resolvers to keep open cannot be told.
 */
export const readNamespaceDnsServers = async (
  ctx: DockerAdapterContext,
  network: string,
): Promise<ReadonlyArray<Cidr>> => {
  const cached = ctx.cache.dnsServersRead;
  if (cached !== undefined && Date.now() - cached.at < EGRESS_FACTS_TTL_MS) return cached.servers;
  const result = await ctx.commandRunner(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      network,
      "--cap-drop",
      "ALL",
      "--entrypoint",
      "cat",
      ctx.networkGuardImage,
      "/etc/resolv.conf",
    ],
    { timeoutMs: NETWORK_GUARD_TIMEOUT_MS },
  );
  const servers = namespaceDnsServers(result.stdout);
  if (servers === undefined) {
    throw new Error(
      "Docker wrote no '# ExtServers:' line into a container's resolv.conf, so the resolvers its DNS forwards to cannot be told (Docker Engine 25 or newer writes it)",
    );
  }
  ctx.cache.dnsServersRead = { at: Date.now(), servers };
  return servers;
};

export const detectedHostAddresses = async (
  ctx: DockerAdapterContext,
): Promise<ReadonlyArray<Cidr>> => {
  const cached = ctx.cache.hostAddressesRead;
  if (cached !== undefined && Date.now() - cached.at < EGRESS_FACTS_TTL_MS) {
    return cached.addresses;
  }
  const result = await ctx.commandRunner(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "host",
      "--cap-drop",
      "ALL",
      "--entrypoint",
      "ip",
      ctx.networkGuardImage,
      "-o",
      "addr",
      "show",
      "scope",
      "global",
    ],
    { timeoutMs: NETWORK_GUARD_TIMEOUT_MS },
  );
  const addresses = publicHostAddresses(result.stdout);
  ctx.cache.hostAddressesRead = { at: Date.now(), addresses };
  return addresses;
};
