/**
 * The workspace daemon's control scope and socket: its mount, its endpoint, and the readiness wait on it.
 */

import { chmod, lstat, mkdir, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join as joinPath } from "node:path";

import { delay } from "./cli.js";
import {
  CONTROL_SCOPE_LABEL,
  CONTROL_SCOPE_PRIVATE_MODE,
  CONTROL_SOCKET_CONTAINER_PATH,
  READINESS_POLL_INTERVAL_MS,
} from "./config.js";
import { inspectContainerState, readContainerLogs } from "./containers.js";
import type { DockerAdapterContext } from "./context.js";
import { createAdapterError } from "./errors.js";

/**
 * Build the legacy control-socket bind mount with its original recursive mkdir behavior. A
 * scope the launch names, or one the workspace's processes reach `session.sock` in, is given its
 * mode (`mode`), and must be a directory, never a link: the caller may have made it, and bound
 * its sockets in it, before the launch. Nothing in it is removed.
 */
export const buildControlSocketMountArgs = async (
  ctx: DockerAdapterContext,
  scope: string,
  mode: number | undefined,
): Promise<string[]> => {
  if (ctx.controlSocketHostDir === undefined) {
    return [];
  }
  const hostDir = joinPath(ctx.controlSocketHostDir, scope);
  await mkdir(hostDir, { recursive: true, mode: CONTROL_SCOPE_PRIVATE_MODE });
  if (mode !== undefined) {
    const found = await lstat(hostDir);
    if (!found.isDirectory()) {
      throw createAdapterError(
        "adapter-unavailable",
        `The control scope '${scope}' in ${ctx.controlSocketHostDir} is not a directory; refusing to mount it.`,
      );
    }
    await chmod(hostDir, mode);
  }
  return ["-v", `${hostDir}:/run/sealant`];
};

export const controlScopeOf = async (
  ctx: DockerAdapterContext,
  container: string,
): Promise<string | undefined> => {
  if (ctx.controlSocketHostDir === undefined) return undefined;
  try {
    const result = await ctx.commandRunner("docker", [
      "inspect",
      "--format",
      `{{index .Config.Labels "${CONTROL_SCOPE_LABEL}"}}`,
      container,
    ]);
    const scope = result.stdout.trim();
    return scope.length === 0 || scope === "<no value>" ? undefined : scope;
  } catch {
    return undefined;
  }
};

/**
 * Resolve the workspace's *control* endpoint (gateway-spec §4.3). The inner sshd is gone — the gateway
 * no longer dials an `ssh://root@host:2222` URI; it reaches the daemon control socket. The default
 * reach is `docker exec` into the container (keyed by container id, which the adapter already returns
 * as `resourceId`). When the §2.2 bind-mount fast path is enabled, the daemon socket is reachable on
 * the host at `<controlSocketHostDir>/<containerName>/control.sock`, so we surface that path instead.
 *
 * The string is purely informational for downstream wiring: the gateway derives its `ControlTarget`
 * from the runtime `resourceId` + the fixed in-container socket path (`toControlTarget`), so the
 * control-socket reach does not depend on this value. We return a non-`ssh://` descriptor so nothing
 * mistakes the workspace for an sshd-exposing host.
 */
export const resolveControlEndpoint = (
  ctx: DockerAdapterContext,
  containerId: string,
  scope: string,
): string => {
  if (ctx.controlSocketHostDir !== undefined) {
    return `unix://${joinPath(ctx.controlSocketHostDir, scope, "control.sock")}`;
  }
  return `docker-exec://${containerId}${CONTROL_SOCKET_CONTAINER_PATH}`;
};

export const canConnectToControlSocket = async (
  ctx: DockerAdapterContext,
  socketPath: string,
): Promise<boolean> => {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let settled = false;
    const finish = (accepting: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(accepting);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(READINESS_POLL_INTERVAL_MS, () => finish(false));
  });
};

/**
 * True once the daemon control socket is accepting. Strict volume mode proves a connection, so a
 * stale socket inode cannot report readiness; legacy bind mode retains its historical stat probe.
 */
export const isControlSocketAccepting = async (
  ctx: DockerAdapterContext,
  containerId: string,
  scope: string,
): Promise<boolean> => {
  if (ctx.controlSocketHostDir !== undefined) {
    const socketPath = joinPath(ctx.controlSocketHostDir, scope, "control.sock");
    if (ctx.volumeMappings !== undefined) {
      return canConnectToControlSocket(ctx, socketPath);
    }
    try {
      const stats = await stat(socketPath);
      return stats.isSocket();
    } catch {
      return false;
    }
  }
  try {
    await ctx.commandRunner("docker", [
      "exec",
      containerId,
      "test",
      "-S",
      CONTROL_SOCKET_CONTAINER_PATH,
    ]);
    return true;
  } catch {
    return false;
  }
};

/**
 * Block until the workspace's control socket is accepting — the HONEST readiness signal. `sealantd`
 * binds the socket only after `rm -rf` + `git clone` + runtime-health, so "container running"
 * precedes "socket accepting" by (mostly) the clone duration. Polls within a bounded budget; fails
 * fast if the container exits during boot (e.g. clone failure -> daemon exit 1). The launch owner
 * removes only a container it created; an adopted live container is left intact for retry safety.
 */
export const awaitControlSocketReady = async (
  ctx: DockerAdapterContext,
  containerId: string,
  containerName: string,
  /** The container's control scope, where its `control.sock` is. */
  scope: string,
  signal?: AbortSignal,
): Promise<void> => {
  const deadline = Date.now() + ctx.readinessTimeoutMs;
  for (;;) {
    if (signal?.aborted === true) {
      throw createAdapterError("adapter-unavailable", "The readiness wait was abandoned.");
    }
    if (await isControlSocketAccepting(ctx, containerId, scope)) {
      return;
    }

    const state = await inspectContainerState(ctx, containerId).catch(() => undefined);
    if (state !== undefined && !state.running) {
      const logs = await readContainerLogs(ctx, containerId);
      throw createAdapterError(
        "adapter-unavailable",
        `Workspace container '${containerName}' exited during boot before its control socket was ready (status: ${state.status}, exitCode: ${state.exitCode}).${
          logs === undefined ? "" : ` Logs:\n${logs}`
        }`,
      );
    }

    if (Date.now() > deadline) {
      const logs = await readContainerLogs(ctx, containerId);
      throw createAdapterError(
        "adapter-unavailable",
        `Workspace container '${containerName}' control socket did not become ready within ${ctx.readinessTimeoutMs}ms.${
          logs === undefined ? "" : ` Logs:\n${logs}`
        }`,
      );
    }

    await delay(READINESS_POLL_INTERVAL_MS);
  }
};
