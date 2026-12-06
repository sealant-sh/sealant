/**
 * A workspace's own egress network (per-workspace egress) or isolated network (behind its egress proxy):
 * made, restored for a retained container, and removed with its subnet.
 */

import { Effect, Result } from "effect";

import { EGRESS_PROXY_BACKED_LABEL } from "../docker-egress-proxy.js";
import {
  attachedNetworks,
  mirrorConnectArgv,
  workspaceEgressNetworkCreateArgv,
  workspaceEgressNetworkName,
} from "../docker-egress.js";
import { isolatedNetworkName } from "../egress-proxy-orchestrator.js";
import { type RuntimeAdapterError, adapterFail, runtimeAdapterError } from "../runtime-call.js";
import { dockerCall } from "./cli.js";
import type { DockerAdapterContext } from "./context.js";
import { createAdapterError } from "./errors.js";
import { lookupNetwork, removeNetworkDefinitively } from "./networks.js";
import type { DockerWorkspaceEgressOptions } from "./types.js";

/**
 * The workspace's own egress network, on the subnet sealant holds for it: created when missing,
 * found when a launch of the same run (or a retained container) already has it. Configured
 * mirrors join it before the workspace runs, so its first install already resolves them.
 */
export const ensureEgressNetwork = (
  ctx: DockerAdapterContext,
  egress: DockerWorkspaceEgressOptions,
  containerName: string,
  step: <A>(work: () => Promise<A>) => Effect.Effect<A, RuntimeAdapterError>,
): Effect.Effect<string, RuntimeAdapterError> => {
  return Effect.gen(function* () {
    const name = workspaceEgressNetworkName(containerName);
    const found = yield* step(() => lookupNetwork(ctx, name));
    if (found === "unknown") {
      return yield* adapterFail(
        createAdapterError(
          "adapter-unavailable",
          `Whether the egress network '${name}' exists could not be told.`,
        ),
      );
    }
    if (found === "absent") {
      const subnet = yield* egress.subnets
        .allocate({ name, owner: containerName })
        .pipe(Effect.mapError(runtimeAdapterError));
      const created = yield* Effect.result(
        step(() =>
          ctx.commandRunner("docker", [
            ...workspaceEgressNetworkCreateArgv(name, subnet, containerName),
          ]),
        ),
      );
      // A concurrent launch of the same run may have made it first.
      if (Result.isFailure(created) && (yield* step(() => lookupNetwork(ctx, name))) === "absent") {
        yield* Effect.ignore(egress.subnets.release(name));
        return yield* adapterFail(
          createAdapterError(
            "adapter-unavailable",
            `Could not create the egress network '${name}' on ${subnet}: ${created.failure.message}`,
          ),
        );
      }
    }
    yield* step(() => joinWorkspaceMirrors(ctx, egress, name));
    return name;
  });
};

/**
 * Connect each workspace mirror container to a workspace's egress network under its host names.
 * Best effort: a mirror that is missing, stopped or already joined changes nothing, and a
 * workspace that cannot reach a mirror falls back to the upstream registry.
 */
export const joinWorkspaceMirrors = async (
  ctx: DockerAdapterContext,
  egress: DockerWorkspaceEgressOptions,
  network: string,
): Promise<void> => {
  for (const mirror of egress.mirrors ?? []) {
    await ctx
      .commandRunner("docker", [...mirrorConnectArgv(network, mirror)])
      .catch(() => undefined);
  }
};

/**
 * Before a retained container starts again: its egress network back, when something removed it
 * (the container is reattached on the same subnet), and the mirrors on it again (one recreated
 * since the park is not).
 */
export const restoreEgressNetwork = (
  ctx: DockerAdapterContext,
  egress: DockerWorkspaceEgressOptions,
  reference: string,
  containerId: string,
): Effect.Effect<void, RuntimeAdapterError> => {
  return Effect.gen(function* () {
    const name = workspaceEgressNetworkName(reference);
    const found = yield* dockerCall(() => lookupNetwork(ctx, name));
    if (found === "unknown") {
      return yield* adapterFail(
        createAdapterError(
          "adapter-unavailable",
          `Whether the egress network '${name}' of '${reference}' exists could not be told.`,
        ),
      );
    }
    if (found !== "absent") {
      yield* dockerCall(() => joinWorkspaceMirrors(ctx, egress, name));
      // The container must be on this network, not on one of the same name since removed.
      const inspected = yield* dockerCall(() =>
        ctx.commandRunner("docker", [
          "inspect",
          "--format",
          "{{json .NetworkSettings.Networks}}",
          containerId,
        ]),
      );
      if (attachedNetworks(inspected.stdout).ids[name] === found.id) return;
    } else {
      yield* ensureEgressNetwork(ctx, egress, reference, dockerCall);
    }
    // The stopped container names another network's id: drop that endpoint, join anew.
    yield* dockerCall(async () => {
      await ctx
        .commandRunner("docker", ["network", "disconnect", "--force", name, containerId])
        .catch(() => undefined);
      await ctx.commandRunner("docker", ["network", "connect", name, containerId]);
    });
  });
};

export const isProxyBacked = async (
  ctx: DockerAdapterContext,
  containerId: string,
): Promise<boolean> => {
  const result = await ctx.commandRunner("docker", [
    "inspect",
    "--format",
    `{{index .Config.Labels "${EGRESS_PROXY_BACKED_LABEL}"}}`,
    containerId,
  ]);
  return result.stdout.trim() === "true";
};

/**
 * Before a retained proxy-backed container starts again: its isolated network back when
 * something removed it, and the container on it (not on one of the same name since removed).
 */
export const restoreIsolatedNetwork = (
  ctx: DockerAdapterContext,
  reference: string,
  containerId: string,
): Effect.Effect<void, RuntimeAdapterError> => {
  const proxies = ctx.proxies;
  if (proxies === undefined) {
    return adapterFail(
      createAdapterError(
        "adapter-unavailable",
        `Workspace container '${reference}' runs behind an egress proxy, and this worker runs none.`,
      ),
    );
  }
  return proxies
    .prepareNetworks(reference)
    .pipe(Effect.andThen(dockerCall(() => reattachIsolatedNetwork(ctx, reference, containerId))));
};

export const reattachIsolatedNetwork = async (
  ctx: DockerAdapterContext,
  reference: string,
  containerId: string,
): Promise<void> => {
  const name = isolatedNetworkName(reference);
  const found = await lookupNetwork(ctx, name);
  if (found === "unknown" || found === "absent") {
    throw createAdapterError(
      "adapter-unavailable",
      `The isolated network '${name}' of '${reference}' could not be found after it was prepared.`,
    );
  }
  const inspected = await ctx.commandRunner("docker", [
    "inspect",
    "--format",
    "{{json .NetworkSettings.Networks}}",
    containerId,
  ]);
  if (attachedNetworks(inspected.stdout).ids[name] === found.id) return;
  await ctx
    .commandRunner("docker", ["network", "disconnect", "--force", name, containerId])
    .catch(() => undefined);
  await ctx.commandRunner("docker", ["network", "connect", name, containerId]);
};

/**
 * Remove a workspace's egress network once its container is gone, then release its subnet. Every
 * container still attached (the mirrors) is disconnected first: Docker refuses to remove a
 * network with an endpoint on it. A network whose presence cannot be told, or that the daemon
 * will not remove, fails the call and keeps the subnet held, so nothing is reused under it.
 */
export const removeEgressNetwork = (
  ctx: DockerAdapterContext,
  egress: DockerWorkspaceEgressOptions,
  reference: string,
  step: <A>(work: () => Promise<A>) => Effect.Effect<A, RuntimeAdapterError>,
): Effect.Effect<void, RuntimeAdapterError> => {
  return step(() => dropEgressNetwork(ctx, reference)).pipe(
    Effect.andThen(
      egress.subnets
        .release(workspaceEgressNetworkName(reference))
        .pipe(Effect.mapError(runtimeAdapterError)),
    ),
  );
};

export const dropEgressNetwork = async (
  ctx: DockerAdapterContext,
  reference: string,
): Promise<void> => {
  const name = workspaceEgressNetworkName(reference);
  const found = await lookupNetwork(ctx, name);
  if (found === "unknown") {
    throw createAdapterError(
      "adapter-unavailable",
      `Workspace container '${reference}' was removed, but whether its egress network '${name}' remains could not be told.`,
    );
  }
  if (found !== "absent") {
    const attached = await ctx
      .commandRunner("docker", [
        "network",
        "inspect",
        "--format",
        "{{range .Containers}}{{.Name}}\n{{end}}",
        found.id,
      ])
      .then(
        (result) =>
          result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        () => [],
      );
    for (const container of attached) {
      await ctx
        .commandRunner("docker", ["network", "disconnect", "--force", found.id, container])
        .catch(() => undefined);
    }
    await removeNetworkDefinitively(ctx, found.id, name);
  }
};
