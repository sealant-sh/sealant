/**
 * `stop`: ending a workspace container (`end`), removing it and what it made (`remove`), or both.
 */

import { Effect } from "effect";

import {
  type RuntimeAdapterStopInput,
  type RuntimeAdapterStopResult,
  parseRuntimeAdapterStopInput,
  parseRuntimeAdapterStopResult,
  removalRefused,
} from "../runtime-adapter.js";
import { type RuntimeAdapterError, adapterSync } from "../runtime-call.js";
import { dockerCall } from "./cli.js";
import { CONCURRENT_REMOVAL_WAIT_MS, DOCKER_ADAPTER_ID } from "./config.js";
import {
  awaitContainerGone,
  containerStopGrace,
  inspectContainerByName,
  inspectContainerState,
  isContainerNameAbsent,
  removeContainerDefinitively,
} from "./containers.js";
import type { DockerAdapterContext } from "./context.js";
import { removeEgressNetwork } from "./egress.js";
import {
  createAdapterError,
  describeKillFailure,
  isDaemonErrorResponse,
  isNoSuchContainerError,
  isRemovalInProgressError,
} from "./errors.js";
import { lookupNetwork, removeNetworkDefinitively } from "./networks.js";

/**
 * Stop a workspace container. Workspaces are ephemeral, so stop = remove (`docker rm -f`) —
 * there is no resumable container state to keep. A planned stop sends SIGTERM first
 * (`docker stop -t <grace>`) so sealantd's final capture flush runs before anything is killed;
 * a fenced stop kills outright. Idempotent: a container that is already gone reports
 * `not-found`, which callers treat as success. Any other failure (daemon unreachable,
 * permission) surfaces — reporting "stopped" while the container is still alive would leak it.
 *
 * In phases (`keepsRemains`): `end` is `endContainer` — the executor ends and nothing of it runs
 * once it returns, its container kept exited with its disk and sidecar; `remove` is the removal
 * below with nothing signalled again. Absent, both.
 */
export const stopExecutor = (
  ctx: DockerAdapterContext,
  input: RuntimeAdapterStopInput,
): Effect.Effect<RuntimeAdapterStopResult, RuntimeAdapterError> => {
  return Effect.gen(function* () {
    const parsed = yield* adapterSync(() => parseRuntimeAdapterStopInput(input));
    if (parsed.phase === "end") return yield* dockerCall(() => endContainer(ctx, parsed));
    const removed = yield* dockerCall(() => removeExecutor(ctx, parsed));
    const reference = parsed.reference;
    if (reference !== undefined && ctx.executorNetworks !== undefined) {
      yield* ctx.executorNetworks.removed(reference).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Resource reach could not detach a removed executor", {
            container: reference,
            error: error.message,
          }),
        ),
      );
    }
    yield* dockerCall(() => removeExecutorNetwork(ctx, parsed, removed));
    if (ctx.egress !== undefined && reference !== undefined) {
      yield* removeEgressNetwork(ctx, ctx.egress, reference, dockerCall);
    }
    // The workspace's egress proxy and its two networks, when it had them (a no-op otherwise).
    const proxies = ctx.proxies;
    if (proxies !== undefined && reference !== undefined) {
      yield* proxies.remove(reference);
    }
    // Retain the control directory: a concurrent launch can reuse it immediately after removal.
    return yield* adapterSync(() =>
      parseRuntimeAdapterStopResult({
        adapter: DOCKER_ADAPTER_ID,
        resourceId: parsed.resourceId,
        outcome: removed.outcome,
      }),
    );
  });
};

/** What `removeExecutor` removed, and the sidecar network it found before the container went. */
export interface RemovedExecutor {
  readonly outcome: "stopped" | "not-found";
  readonly network: { id: string } | "absent" | "unknown" | undefined;
  readonly networkName: string | undefined;
}

/**
 * The removal of the container and its sidecar. Answers what the rest of the stop removes: the
 * sidecar network as it was found before the container went.
 */
export const removeExecutor = async (
  ctx: DockerAdapterContext,
  parsed: RuntimeAdapterStopInput,
): Promise<RemovedExecutor> => {
  let outcome: "stopped" | "not-found" = "stopped";

  const sidecarName = parsed.reference === undefined ? undefined : `${parsed.reference}-docker`;
  const networkName = parsed.reference === undefined ? undefined : `${parsed.reference}-network`;
  // Snapshot sidecar identities before removing the workspace frees its deterministic name.
  // Failed or empty inspections preserve resources rather than falling back to deletion by name.
  // The sidecar network is looked up even when the sidecar is gone: a retained executor's
  // sidecar may have been parked (`parkRetained`) and removed with `--rm`, and its network
  // would otherwise outlive the workspace. Docker refuses to remove a network still in use.
  const service =
    sidecarName === undefined ? undefined : await inspectContainerByName(ctx, sidecarName);
  // The network without a sidecar only once the sidecar's absence is proven (a failed or
  // inconclusive inspection keeps both — and fails the stop below, so nothing hides them).
  const sidecarAbsent =
    service === undefined && sidecarName !== undefined
      ? await isContainerNameAbsent(ctx, sidecarName)
      : false;
  const network =
    networkName === undefined || (service === undefined && !sidecarAbsent)
      ? undefined
      : await lookupNetwork(ctx, networkName);

  // The `remove` phase follows an `end` that already ran the planned stop: nothing to signal.
  if (parsed.fence !== true && parsed.phase !== "remove") await plannedStop(ctx, parsed);

  try {
    // `-v` takes the container's anonymous volumes with it: the dind sidecar declares one for
    // its image store, and without this every workspace left an orphan volume behind.
    await ctx.commandRunner("docker", ["rm", "-f", "-v", parsed.resourceId]);
  } catch (error) {
    let gone = isNoSuchContainerError(error);
    let present = false;
    if (!gone) {
      // The error prose didn't identify a missing container. Check structurally before failing
      // so idempotency doesn't hinge on docker's error copy: a follow-up inspect that itself
      // reports the container missing proves it's gone; an inspect that succeeds (container
      // exists) or fails differently (daemon unreachable) means the rm failure is real.
      try {
        await inspectContainerState(ctx, parsed.resourceId);
        present = true;
      } catch (inspectError) {
        gone = isNoSuchContainerError(inspectError);
      }
    }
    const inProgress = isRemovalInProgressError(error);
    if (!gone && inProgress) {
      // Another removal of this container is under way: wait for it rather than fail a stop
      // that is completing (and record `stop-failed` for it).
      gone = await awaitContainerGone(ctx, parsed.resourceId, CONCURRENT_REMOVAL_WAIT_MS);
    }
    if (!gone) {
      const message = error instanceof Error ? error.message : "Unknown docker rm error.";
      const failure = createAdapterError(
        "adapter-unavailable",
        `Failed to remove workspace container '${parsed.reference ?? parsed.resourceId}': ${message}`,
      );
      // The daemon answered the removal with an error and the container is still there, with
      // no removal of it under way: definitively not removed (review 9 #5). Any other failure
      // (the CLI lost the daemon mid-request) is an outcome nobody knows.
      throw present && !inProgress && isDaemonErrorResponse(error)
        ? removalRefused(failure)
        : failure;
    }
    outcome = "not-found";
  }

  // What is left beside the container. A stop reports success only once nothing of the
  // workspace remains: a sidecar the daemon would not remove, one whose presence (or the
  // network's) could not be told, or a network the daemon still has fails it — the caller's
  // record of the removal stays unwritten and the remains sweep asks again — rather than being
  // left behind for good behind a stop reported done.
  const workspace = parsed.reference ?? parsed.resourceId;
  if (service !== undefined) {
    if (!(await removeContainerDefinitively(ctx, service.id))) {
      throw createAdapterError(
        "adapter-unavailable",
        `Workspace container '${workspace}' was removed, but its Docker sidecar '${sidecarName ?? service.id}' is still present after its removal was asked.`,
      );
    }
  } else if (sidecarName !== undefined && !sidecarAbsent) {
    throw createAdapterError(
      "adapter-unavailable",
      `Workspace container '${workspace}' was removed, but whether its Docker sidecar '${sidecarName}' remains could not be told.`,
    );
  }
  return { outcome, network, networkName };
};

export const removeExecutorNetwork = async (
  ctx: DockerAdapterContext,
  parsed: RuntimeAdapterStopInput,
  removed: RemovedExecutor,
): Promise<void> => {
  const { network, networkName } = removed;
  const workspace = parsed.reference ?? parsed.resourceId;
  if (network === "unknown") {
    throw createAdapterError(
      "adapter-unavailable",
      `Workspace container '${workspace}' was removed, but whether its network '${networkName ?? ""}' remains could not be told.`,
    );
  }
  if (network !== undefined && network !== "absent") {
    await removeNetworkDefinitively(ctx, network.id, networkName ?? network.id);
  }
};

/**
 * SIGTERM, then up to the grace for sealantd to flush and exit: the grace the container was
 * created with (`STOP_GRACE_LABEL`, longer for a capture-sourced workspace; its StopTimeout on a
 * container created before the label), never below the configured grace. Its failure is not the stop's: a container already gone
 * or already stopped is settled by what follows (the end's own look, or the removal), which
 * also surfaces a daemon that cannot be reached.
 */
export const plannedStop = async (
  ctx: DockerAdapterContext,
  parsed: RuntimeAdapterStopInput,
): Promise<void> => {
  const graceSeconds = await containerStopGrace(ctx, parsed.resourceId);
  await ctx
    .commandRunner("docker", [
      "stop",
      "-t",
      String(Math.max(graceSeconds ?? 0, ctx.stopGraceSeconds)),
      parsed.resourceId,
    ])
    .catch(() => undefined);
};

/**
 * The `end` phase of a stop: the executor ends (the planned SIGTERM and its grace, or the
 * fenced kill) and nothing of it runs once this returns; its container stays, exited, with its
 * disk and sidecar, for the `remove` phase. A container still running after this is a failure
 * (recording "stopped" over it would leak it); one already gone is `not-found`.
 */
export const endContainer = async (
  ctx: DockerAdapterContext,
  parsed: RuntimeAdapterStopInput,
): Promise<RuntimeAdapterStopResult> => {
  if (parsed.fence !== true) await plannedStop(ctx, parsed);
  // Idempotent over an exited container ("is not running"); what the planned stop did not end
  // within its grace, or a fenced stop, ends here (the daemon waits for the exit before it
  // answers a SIGKILL). The state is read after it, never assumed. Its failure is kept for
  // that reading: the daemon answering and refusing (a permission) over a container still
  // running is the runtime's definitive refusal (review 9 #5), so the removal is given up and
  // decided again rather than left issued for good; any other failure is an outcome nobody
  // knows.
  const killFailure = await ctx.commandRunner("docker", ["kill", parsed.resourceId]).then(
    () => undefined,
    (error: unknown) => error,
  );
  let outcome: "stopped" | "not-found" = "stopped";
  try {
    const state = await inspectContainerState(ctx, parsed.resourceId);
    if (state.running) {
      const kill =
        killFailure === undefined
          ? "the kill was accepted"
          : `kill: ${describeKillFailure(killFailure)}`;
      const failure = createAdapterError(
        "adapter-unavailable",
        `Workspace container '${parsed.reference ?? parsed.resourceId}' is still running after it was asked to end (status: ${state.status}; ${kill}).`,
      );
      throw killFailure !== undefined && isDaemonErrorResponse(killFailure)
        ? removalRefused(failure)
        : failure;
    }
  } catch (error) {
    if (!isNoSuchContainerError(error)) throw error;
    outcome = "not-found";
  }
  return parseRuntimeAdapterStopResult({
    adapter: DOCKER_ADAPTER_ID,
    resourceId: parsed.resourceId,
    outcome,
  });
};
