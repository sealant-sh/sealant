/**
 * `DockerRuntimeAdapter`: a workspace as a Docker container on one host. The class holds the
 * adapter's context and hands each call to the module that does the work.
 */

import type { Effect, Scope } from "effect";

import type { DockerMemoryLimits } from "../docker-memory-limits.js";
import type { EgressProxyOrchestrator } from "../egress-proxy-orchestrator.js";
import type { RuntimeAdapterLaunchHooks, RuntimeLaunchIdentity } from "../launch-retention.js";
import {
  scopedExitWatch,
  type RuntimeAdapter,
  type RuntimeAdapterExitWatchInput,
  type RuntimeAdapterInspectInput,
  type RuntimeAdapterInspectResult,
  type RuntimeAdapterLaunchInput,
  type RuntimeAdapterLaunchResult,
  type RuntimeAdapterParkInput,
  type RuntimeAdapterParkResult,
  type RuntimeAdapterRecoverInput,
  type RuntimeAdapterRecoverResult,
  type RuntimeAdapterStopInput,
  type RuntimeAdapterStopResult,
  type RuntimeAdapterSupport,
  type RuntimeAdapterSupportInput,
} from "../runtime-adapter.js";
import type { RuntimeAdapterError } from "../runtime-call.js";
import { dockerCall } from "./cli.js";
import { DOCKER_ADAPTER_ID } from "./config.js";
import { makeDockerAdapterContext, type DockerAdapterContext } from "./context.js";
import { prepareNetworkGuard } from "./guard.js";
import { egressHostPolicy, memoryLimits } from "./host.js";
import { dockerSupport } from "./launch-args.js";
import { launchExecutor } from "./launch.js";
import { inspectExecutor, locateExecutor, parkExecutor, recoverExecutor } from "./recovery.js";
import { stopExecutor } from "./stop.js";
import type { DockerRuntimeAdapterOptions } from "./types.js";
import { openExitWatch } from "./watch.js";

export class DockerRuntimeAdapter implements RuntimeAdapter {
  public readonly id = DOCKER_ADAPTER_ID;

  /**
   * An exited container keeps its writable layer, its sidecar and its network until `rm`: the
   * worker stops in two phases (`end`, the record, `remove`), and the exit reconciler removes the
   * remains of a `stopped` instance whose removal was never recorded.
   */
  public readonly keepsRemains = true;

  /** Each container mounts its own scope of `controlSocketHostDir` at `/run/sealant`. */
  public readonly hasControlScopes: boolean;

  readonly #context: DockerAdapterContext;

  public constructor(options: DockerRuntimeAdapterOptions = {}) {
    this.#context = makeDockerAdapterContext(options);
    this.hasControlScopes = options.controlSocketHostDir !== undefined;
  }

  /** The egress proxies this adapter runs, for the worker's lease and revocation sweep. */
  public get egressProxies(): EgressProxyOrchestrator | undefined {
    return this.#context.proxies;
  }

  /** See `egressHostPolicy` in `./host.ts`. */
  public egressHostPolicy(): Promise<{
    readonly operatorAllowedPrivateCidrs: readonly string[];
    readonly hostPublicIps: readonly string[];
  }> {
    return egressHostPolicy(this.#context);
  }

  /** See `memoryLimits` in `./host.ts`. */
  public memoryLimits(): Promise<DockerMemoryLimits> {
    return memoryLimits(this.#context);
  }

  /** See `prepareNetworkGuard` in `./guard.ts`. */
  public prepareNetworkGuard(): Promise<{ readonly image: string; readonly pulled: boolean }> {
    return prepareNetworkGuard(this.#context);
  }

  public supports(input: RuntimeAdapterSupportInput): RuntimeAdapterSupport {
    return dockerSupport(this.#context, input);
  }

  /** See `launchExecutor` in `./launch.ts`. */
  public readonly launch = (
    input: RuntimeAdapterLaunchInput,
    hooks?: RuntimeAdapterLaunchHooks,
  ): Effect.Effect<RuntimeAdapterLaunchResult, RuntimeAdapterError> =>
    launchExecutor(this.#context, input, hooks);

  /** See `inspectExecutor` in `./recovery.ts`. */
  public readonly inspect = (
    input: RuntimeAdapterInspectInput,
  ): Effect.Effect<RuntimeAdapterInspectResult, RuntimeAdapterError> =>
    dockerCall(() => inspectExecutor(this.#context, input));

  /** See `recoverExecutor` in `./recovery.ts`. */
  public readonly recover = (
    input: RuntimeAdapterRecoverInput,
  ): Effect.Effect<RuntimeAdapterRecoverResult, RuntimeAdapterError> =>
    recoverExecutor(this.#context, input);

  /** See `parkExecutor` in `./recovery.ts`. */
  public readonly parkRetained = (
    input: RuntimeAdapterParkInput,
  ): Effect.Effect<RuntimeAdapterParkResult, RuntimeAdapterError> =>
    dockerCall(() => parkExecutor(this.#context, input));

  /** See `locateExecutor` in `./recovery.ts`. */
  public readonly locate = (input: {
    readonly runId: string;
  }): Effect.Effect<RuntimeLaunchIdentity | undefined, RuntimeAdapterError> =>
    dockerCall(() => locateExecutor(this.#context, input));

  /** See `openExitWatch` in `./watch.ts`. */
  public watchExits(input: RuntimeAdapterExitWatchInput): Effect.Effect<void, never, Scope.Scope> {
    return scopedExitWatch(() => openExitWatch(this.#context, input));
  }

  /** See `stopExecutor` in `./stop.ts`. */
  public readonly stop = (
    input: RuntimeAdapterStopInput,
  ): Effect.Effect<RuntimeAdapterStopResult, RuntimeAdapterError> =>
    stopExecutor(this.#context, input);
}
