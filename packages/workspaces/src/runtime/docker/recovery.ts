/**
 * A launched container's life after launch: `inspect`, `recover`, `parkRetained` and `locate`.
 */

import { Effect } from "effect";

import type { RuntimeLaunchIdentity } from "../launch-retention.js";
import {
  type RuntimeAdapterInspectInput,
  type RuntimeAdapterInspectResult,
  type RuntimeAdapterParkInput,
  type RuntimeAdapterParkResult,
  type RuntimeAdapterRecoverInput,
  type RuntimeAdapterRecoverResult,
  SEALANTD_EXIT_NOTHING_TO_SAVE,
  nothingToSaveDetail,
} from "../runtime-adapter.js";
import type { RuntimeAdapterError } from "../runtime-call.js";
import { dockerCall } from "./cli.js";
import { DOCKER_ADAPTER_ID } from "./config.js";
import {
  inspectContainerByName,
  inspectContainerState,
  readContainerLogs,
  readContainerName,
  writeRecoveryMarker,
  type ContainerState,
} from "./containers.js";
import type { DockerAdapterContext } from "./context.js";
import {
  awaitControlSocketReady,
  controlScopeOf,
  resolveControlEndpoint,
} from "./control-socket.js";
import { unparkDockerService } from "./docker-service.js";
import { isProxyBacked, restoreEgressNetwork, restoreIsolatedNetwork } from "./egress.js";
import { createAdapterError, isNoSuchContainerError } from "./errors.js";
import { guardNetworkForRecovery, releaseNetworkGate } from "./guard.js";
import { normalizeContainerToken } from "./launch-args.js";

/**
 * Liveness of one launched container (`docker inspect`). `exited`/`dead` is an exit and
 * carries the exit code plus a log tail (the container is about to be removed, so this is the
 * post-mortem); a container the daemon no longer knows — or is removing — is `missing`; every
 * other state (running, paused, restarting) is `running`.
 */
export const inspectExecutor = async (
  ctx: DockerAdapterContext,
  input: RuntimeAdapterInspectInput,
): Promise<RuntimeAdapterInspectResult> => {
  const containerId = input.resourceId;
  let state: ContainerState;
  try {
    state = await inspectContainerState(ctx, containerId);
  } catch (error) {
    if (isNoSuchContainerError(error)) return { state: "missing" };
    throw error;
  }
  if (state.status === "removing") return { state: "missing" };
  if (state.status !== "exited" && state.status !== "dead") {
    return { state: "running", platformState: state.status };
  }
  const logs = await readContainerLogs(ctx, containerId);
  return {
    state: "exited",
    exitCode: state.exitCode,
    detail: `status: ${state.status}, exitCode: ${state.exitCode}${
      state.error.length > 0 ? `, error: ${state.error}` : ""
    }${logs === undefined ? "" : `\nLogs:\n${logs}`}`,
  };
};

/**
 * Recover a RETAINED container: one kept because its disk holds captures not confirmed saved
 * (sealantd exited 75 after an incomplete final flush, a plain `docker stop`, a failed boot).
 * `docker start` runs it again on its own writable layer and volumes; sealantd boots, finds its
 * staging at or past the head and resumes it without materializing over it (sealantd #99/#105).
 * The container's original command runs again — its lifecycle steps and foreground harness
 * start too (sealantd has no boot mode without them yet) — so the caller asks for a FINAL flush
 * at once: it closes admission, terminates every managed process, snapshots both classes and
 * ships. Waits for the control socket when the adapter verifies readiness.
 */
export const recoverExecutor = (
  ctx: DockerAdapterContext,
  input: RuntimeAdapterRecoverInput,
): Effect.Effect<RuntimeAdapterRecoverResult, RuntimeAdapterError> => {
  return Effect.gen(function* () {
    const prepared = yield* dockerCall(() => prepareRecovery(ctx, input));
    if (prepared.kind === "answered") return prepared.result;
    const { reference } = prepared;
    const egress = ctx.egress;
    if (egress !== undefined && reference !== undefined) {
      if (yield* dockerCall(() => isProxyBacked(ctx, input.resourceId))) {
        // Back on its isolated network, with its proxy left parked: nothing of a recovery
        // needs the network, and nothing it runs reaches out.
        yield* restoreIsolatedNetwork(ctx, reference, input.resourceId);
      } else {
        yield* restoreEgressNetwork(ctx, egress, reference, input.resourceId);
      }
    }
    return yield* dockerCall(() => startRecovery(ctx, input, reference));
  });
};

export const prepareRecovery = async (
  ctx: DockerAdapterContext,
  input: RuntimeAdapterRecoverInput,
): Promise<
  | { readonly kind: "answered"; readonly result: RuntimeAdapterRecoverResult }
  | { readonly kind: "start"; readonly reference: string | undefined }
> => {
  let state: ContainerState;
  try {
    state = await inspectContainerState(ctx, input.resourceId);
  } catch (error) {
    if (isNoSuchContainerError(error)) return { kind: "answered", result: { outcome: "missing" } };
    throw error;
  }
  if (state.status === "removing") return { kind: "answered", result: { outcome: "missing" } };
  if (state.running) return { kind: "answered", result: { outcome: "running" } };
  // A kept container starts with the environment it was created with, so the recovery boot is
  // asked for by a marker in its own filesystem (sealantd reads `/.sealantd-recovery`): no
  // lifecycle step, no dotfiles, no harness, admission closed, its own staging resumed.
  await writeRecoveryMarker(ctx, input.resourceId);
  return {
    kind: "start",
    reference: input.reference ?? (await readContainerName(ctx, input.resourceId)),
  };
};

/**
 * Its Docker sidecar first, when the park stopped it: without it the recovery's FINAL never
 * completes. A recovery that fails to start parks it again (the next attempt unparks it).
 */
export const startRecovery = async (
  ctx: DockerAdapterContext,
  input: RuntimeAdapterRecoverInput,
  reference: string | undefined,
): Promise<RuntimeAdapterRecoverResult> => {
  const unparked = reference === undefined ? false : await unparkDockerService(ctx, reference);
  try {
    await ctx.commandRunner("docker", ["start", input.resourceId]);
    await Promise.all([
      // A container launched behind the network gate waits at it again on every start: released
      // once its guard has run (or failed, which a recovery tolerates so the save goes on).
      guardNetworkForRecovery(ctx, input.resourceId, input.reference ?? input.resourceId).then(() =>
        ctx.egress === undefined ? undefined : releaseNetworkGate(ctx, input.resourceId),
      ),
      ctx.verifyRunning
        ? awaitControlSocketReady(
            ctx,
            input.resourceId,
            input.reference ?? input.resourceId,
            (await controlScopeOf(ctx, input.resourceId)) ?? input.reference ?? input.resourceId,
          )
        : undefined,
    ]);
  } catch (error) {
    // A gated container whose guard failed is still at its gate: halt it, so it neither runs
    // unguarded nor reads as running to the next recovery attempt. Its disk is kept.
    if (ctx.egress !== undefined) {
      await ctx.commandRunner("docker", ["kill", input.resourceId]).catch(() => undefined);
    }
    if (unparked) {
      await parkExecutor(ctx, {
        resourceId: input.resourceId,
        ...(reference === undefined ? {} : { reference }),
      }).catch(() => undefined);
    }
    // The recovery boot found nothing to save (it never materialized): said as such, the one
    // exit that is not a failure to recover. Any other exit (75: not saved) stays a failure.
    const ended = await inspectContainerState(ctx, input.resourceId).catch(() => undefined);
    if (ended !== undefined && !ended.running && ended.exitCode === SEALANTD_EXIT_NOTHING_TO_SAVE) {
      return {
        outcome: "nothing-to-save",
        detail: nothingToSaveDetail(error instanceof Error ? error.message : String(error)),
      };
    }
    throw error;
  }
  return { outcome: "restarted" };
};

/**
 * Park a RETAINED container that ended: stop its Docker sidecar (`<name>-docker`), the
 * workspace's own dockerd, which a kept executor otherwise leaves running for as long as it is
 * retained (e2e 5: one still up after 28 minutes). Only while the workspace container itself is
 * not running. The sidecar's image store is not kept for the recovery: a sidecar created with
 * `--rm` goes with its anonymous volume, one without stays stopped. Nothing of the executor's
 * own disk is touched, and the sidecar network and the workspace's egress network stay (the
 * container is attached to them; `docker start` needs them).
 *
 * `recover` starts the sidecar again before it starts the workspace container (e2e 6: the
 * recovered daemon's FINAL counts an unreachable workspace Docker daemon as a writer still
 * there), and parks it again when that start fails.
 */
export const parkExecutor = async (
  ctx: DockerAdapterContext,
  input: RuntimeAdapterParkInput,
): Promise<RuntimeAdapterParkResult> => {
  const container = await inspectContainerState(ctx, input.resourceId).catch(() => undefined);
  if (container === undefined || container.running) {
    // Gone (nothing to park beside it), unreadable, or running again (recovered): left alone.
    return { stopped: [] };
  }
  const reference = input.reference ?? (await readContainerName(ctx, input.resourceId));
  if (reference === undefined) {
    return { stopped: [] };
  }
  const stopped: string[] = [];
  const service = await inspectContainerByName(ctx, `${reference}-docker`);
  if (service !== undefined && service.running) {
    await ctx.commandRunner("docker", ["stop", "-t", "10", service.id]);
    stopped.push(`${reference}-docker`);
  }
  // Its egress proxy too: a recovery runs without it (the workspace's work ships over the
  // control directory's sockets, not the network), and its container and networks are kept.
  if (ctx.proxies !== undefined && (await ctx.proxies.park(reference))) {
    stopped.push(`${reference}-proxy`);
  }
  return { stopped };
};

/**
 * The container a launch of `runId` created: every launch of a run names its container
 * `<prefix>-<run>` (`buildContainerName`), so a worker lost between `docker run` and recording
 * the container still leaves it findable. `undefined` only when Docker says no such container.
 */
export const locateExecutor = async (
  ctx: DockerAdapterContext,
  input: {
    readonly runId: string;
  },
): Promise<RuntimeLaunchIdentity | undefined> => {
  const containerName = `${ctx.containerNamePrefix}-${normalizeContainerToken(input.runId) || "run"}`;
  let id: string;
  try {
    const result = await ctx.commandRunner("docker", [
      "inspect",
      "--format",
      "{{.Id}}",
      containerName,
    ]);
    id = result.stdout.trim();
  } catch (error) {
    if (isNoSuchContainerError(error)) return undefined;
    throw error;
  }
  if (id.length === 0) {
    throw createAdapterError(
      "adapter-unavailable",
      `Docker inspect did not return an id for '${containerName}'.`,
    );
  }
  const scope =
    ctx.controlSocketHostDir === undefined
      ? undefined
      : ((await controlScopeOf(ctx, id)) ?? containerName);
  return {
    adapter: DOCKER_ADAPTER_ID,
    resourceId: id,
    reference: containerName,
    endpoint: resolveControlEndpoint(ctx, id, scope ?? containerName),
    ...(scope === undefined ? {} : { controlScope: scope }),
  };
};
