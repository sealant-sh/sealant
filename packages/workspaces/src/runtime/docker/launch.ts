/**
 * `launch`: the networks, the sidecar, the container, its guard and its readiness, and the cleanup of
 * whatever a failed launch made.
 */

import { needsEgressProxy } from "@sealant/api-contracts/network-policy";
import { wantsExecutorSockets } from "@sealant/validators";
import { Cause, Effect, Fiber, Result } from "effect";

import { withLaunchTelemetry } from "../daemon-telemetry.js";
import { egressProxyGateArgs } from "../docker-egress-proxy.js";
import { networkGateArgs } from "../docker-egress.js";
import {
  type RuntimeAdapterLaunchHooks,
  type RuntimeLaunchIdentity,
  abandonLaunch,
  completeReadyLaunch,
  failLaunch,
  launchHoldsCaptures,
  reportStartedLaunch,
} from "../launch-retention.js";
import {
  type RuntimeAdapterLaunchInput,
  type RuntimeAdapterLaunchResult,
  parseRuntimeAdapterLaunchInput,
  parseRuntimeAdapterLaunchResult,
} from "../runtime-adapter.js";
import { type RuntimeAdapterError, adapterFail, adapterSync, adapterTry } from "../runtime-call.js";
import { launchStep } from "./cli.js";
import {
  CONTROL_SCOPE_PRIVATE_MODE,
  CONTROL_SCOPE_SESSION_MODE,
  DOCKER_ADAPTER_ID,
} from "./config.js";
import {
  type DockerContainerAcquisition,
  DockerEndedContainerFound,
  assertContainerRunning,
  isContainerNameAbsent,
  removeContainerDefinitively,
  runOrAdoptContainer,
  writeCredentialFiles,
} from "./containers.js";
import type { DockerAdapterContext } from "./context.js";
import { awaitControlSocketReady, resolveControlEndpoint } from "./control-socket.js";
import {
  type DockerServiceProvision,
  removeOwnedDockerServiceBestEffort,
} from "./docker-service.js";
import { ensureEgressNetwork, removeEgressNetwork } from "./egress.js";
import { createAdapterError } from "./errors.js";
import { gatedCommand, guardNetwork, prepareEgressFacts, releaseNetworkGate } from "./guard.js";
import { assertIsolatedGatewaySupport, assertRuntimeConfigured, egressHostPolicy } from "./host.js";
import { buildContainerName, dockerSupport } from "./launch-args.js";
import { prepareVolumeLaunchMounts } from "./mounts.js";
import { runArgs, type DockerLaunchState } from "./run-args.js";

export const launchExecutor = (
  ctx: DockerAdapterContext,
  input: RuntimeAdapterLaunchInput,
  hooks?: RuntimeAdapterLaunchHooks,
): Effect.Effect<RuntimeAdapterLaunchResult, RuntimeAdapterError> => {
  return Effect.gen(function* () {
    // The launching fiber is current here (`withLaunchTelemetry`).
    const parsed = withLaunchTelemetry(
      yield* adapterSync(() => parseRuntimeAdapterLaunchInput(input)),
      ctx.daemonTelemetry,
    );
    const support = dockerSupport(ctx, { blueprint: parsed.blueprint });
    if (!support.supported) {
      return yield* adapterFail(createAdapterError(support.reason, support.message));
    }
    yield* launchStep(() => assertRuntimeConfigured(ctx, parsed.blueprint.runtime.ociRuntime));

    const containerName = buildContainerName(parsed, ctx.containerNamePrefix);
    // The directory of the control root this container mounts at `/run/sealant`: the one the
    // launch names, where its caller may already serve `capture.sock` and `session.sock`, else
    // the container's own name. None without a control root.
    const sockets = parsed.blueprint.runtime.executorSockets;
    if (
      ctx.controlSocketHostDir === undefined &&
      (parsed.controlScope !== undefined || wantsExecutorSockets(sockets))
    ) {
      return yield* adapterFail(
        createAdapterError(
          "runtime-requirement-unsupported",
          "This Docker worker mounts no control scope (WORKSPACE_CONTROL_SOCKET_HOST_DIR is unset), so it cannot take controlScope or runtime.executorSockets.",
        ),
      );
    }
    const controlScope =
      ctx.controlSocketHostDir === undefined ? undefined : (parsed.controlScope ?? containerName);
    const state: DockerLaunchState = {
      acquisition: undefined,
      dockerService: undefined,
      egressNetworkName: undefined,
      proxyLaunched: false,
      executor: undefined,
    };
    // Read when the launch ends, so it removes what the launch had made by then.
    const cleanup = Effect.suspend(() =>
      cleanupFailedLaunch(
        ctx,
        containerName,
        state.acquisition,
        state.dockerService,
        state.egressNetworkName,
        state.proxyLaunched,
      ),
    );
    return yield* launchContainer(ctx, parsed, hooks, containerName, controlScope, state).pipe(
      // The one preservation policy decides: a capture executor that exists (created, adopted,
      // or found ended) is kept with its sidecar — it may hold the only copy of work; anything
      // else is cleaned up as before.
      Effect.catch((error) =>
        failLaunch({
          blueprint: parsed.blueprint,
          identity: state.executor?.identity,
          runtime: state.executor?.ended === true ? "exited" : "running",
          error,
          cleanup,
        }),
      ),
      // A launch ended by a defect or an interruption (a shutdown, the job given up) gets the
      // same policy, so it leaves no container, sidecar or network behind that it would delete.
      Effect.onError((cause) =>
        Cause.hasFails(cause)
          ? Effect.void
          : abandonLaunch({
              blueprint: parsed.blueprint,
              identity: state.executor?.identity,
              runtime: state.executor?.ended === true ? "exited" : "running",
              cleanup,
            }),
      ),
    );
  });
};

export const launchContainer = (
  ctx: DockerAdapterContext,
  parsed: RuntimeAdapterLaunchInput,
  hooks: RuntimeAdapterLaunchHooks | undefined,
  containerName: string,
  controlScope: string | undefined,
  state: DockerLaunchState,
): Effect.Effect<RuntimeAdapterLaunchResult, RuntimeAdapterError> => {
  return Effect.gen(function* () {
    const sockets = parsed.blueprint.runtime.executorSockets;
    const controlScopeMode =
      sockets?.session === true ? CONTROL_SCOPE_SESSION_MODE : CONTROL_SCOPE_PRIVATE_MODE;
    const holdsCaptures = launchHoldsCaptures(parsed.blueprint);
    const identityOf = (containerId: string): RuntimeLaunchIdentity => ({
      adapter: DOCKER_ADAPTER_ID,
      resourceId: containerId,
      reference: containerName,
      endpoint: resolveControlEndpoint(ctx, containerId, controlScope ?? containerName),
      ...(controlScope === undefined ? {} : { controlScope }),
    });
    const volumeMountPlan = yield* launchStep(() =>
      prepareVolumeLaunchMounts(
        ctx,
        parsed,
        containerName,
        controlScope ?? containerName,
        controlScopeMode,
      ),
    );

    // Every workspace refuses the cloud metadata address unless its blueprint opts in.
    const cloudMetadataReachable = parsed.blueprint.runtime.network.cloudMetadata;
    const imageReference = parsed.publication.image.digestReference;
    // With per-workspace egress: the workspace's own network instead of any shared one, what
    // its guard needs measured on it (a DNS server on a metadata address fails the launch here,
    // with nothing started), and the image's command put behind the network gate, which holds
    // it until the guard's routes are in.
    let gate: ReturnType<typeof networkGateArgs> | undefined;
    // A workspace behind its own egress proxy: the proxy comes up on the workspace's isolated
    // network and takes its first policy before anything of the workspace exists, so the
    // workspace never runs a moment without it (§7.1). Its gate also writes the trust bundle.
    let proxied: { readonly proxyIp: string; readonly caCertPem: string } | undefined;
    // The worker hands a proxy launch for a workspace whose stored state needs one beyond its
    // spec (a host revocation): behind its proxy either way.
    if (needsEgressProxy(parsed.blueprint) || parsed.egressProxy !== undefined) {
      const proxies = ctx.proxies;
      const egress = ctx.egress;
      const launch = parsed.egressProxy;
      if (proxies === undefined || egress === undefined) {
        return yield* adapterFail(
          createAdapterError(
            "adapter-unavailable",
            "This workspace needs its own egress proxy, and this Docker worker runs none.",
          ),
        );
      }
      if (launch === undefined) {
        return yield* adapterFail(
          createAdapterError(
            "adapter-unavailable",
            "This workspace needs its own egress proxy, and its launch carries no executor CA or policy for it.",
          ),
        );
      }
      yield* launchStep(() => assertIsolatedGatewaySupport(ctx));
      state.proxyLaunched = true;
      const hostPolicy = yield* launchStep(() => egressHostPolicy(ctx));
      const proxy = yield* proxies.launchProxy({
        workspaceContainer: containerName,
        launch,
        operatorAllowedPrivateCidrs: hostPolicy.operatorAllowedPrivateCidrs,
        hostPublicIps: hostPolicy.hostPublicIps,
      });
      const isolated = proxy.networks.isolated.name;
      state.egressNetworkName = isolated;
      proxied = { proxyIp: proxy.networks.proxyIp, caCertPem: proxy.caCertPem };
      yield* launchStep(() => prepareEgressFacts(ctx, egress, isolated, cloudMetadataReachable));
      gate = yield* launchStep(() => gatedCommand(ctx, imageReference, egressProxyGateArgs));
    } else if (ctx.egress !== undefined) {
      const egress = ctx.egress;
      const network = yield* ensureEgressNetwork(ctx, egress, containerName, launchStep);
      state.egressNetworkName = network;
      yield* launchStep(() => prepareEgressFacts(ctx, egress, network, cloudMetadataReachable));
      gate = yield* launchStep(() => gatedCommand(ctx, imageReference));
    }
    const args = yield* launchStep(() =>
      runArgs(ctx, parsed, {
        containerName,
        controlScope,
        controlScopeMode,
        volumeMountPlan,
        gate,
        proxied,
        cloudMetadataReachable,
        imageReference,
        holdsCaptures,
        state,
      }),
    );
    const acquisition = yield* launchStep(() =>
      runOrAdoptContainer(ctx, args, containerName, { keepEnded: holdsCaptures }),
    ).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (error.cause instanceof DockerEndedContainerFound) {
            state.executor = { identity: identityOf(error.cause.containerId), ended: true };
          }
        }),
      ),
    );
    state.acquisition = acquisition;
    const { containerId } = acquisition;
    const executor = { identity: identityOf(containerId), ended: false };
    state.executor = executor;
    // From the moment the container runs, beside the readiness wait: the route is in before the
    // launch reports ready, so before any session starts. What sealantd runs at boot on its own
    // (lifecycle steps, the foreground harness) can start up to the guard's run (~0.7 s)
    // earlier. An adopted container gets it too.
    const hooksOfNetworks = ctx.executorNetworks;
    const reached = yield* (
      hooksOfNetworks === undefined
        ? Effect.void
        : hooksOfNetworks.launched({ runId: parsed.runId, executor: containerName }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Resource reach could not attach a launched executor", {
                container: containerName,
                error: error.message,
              }),
            ),
          )
    ).pipe(Effect.forkChild);
    // A gated workspace runs nothing of its own until this releases it. Its guard waits for the
    // reach networks the launch attaches, so their gateways are refused too before it is.
    const guarded = yield* (gate === undefined ? Effect.void : Fiber.join(reached)).pipe(
      Effect.andThen(
        launchStep(() => guardNetwork(ctx, containerId, containerName, cloudMetadataReachable)),
      ),
      Effect.andThen(
        gate === undefined ? Effect.void : launchStep(() => releaseNetworkGate(ctx, containerId)),
      ),
      Effect.forkChild,
    );
    // A launch that fails before both settle stops them: neither attaches networks to, nor
    // guards, a container its cleanup is about to remove.
    yield* Effect.gen(function* () {
      // The reach and the guard start their first commands before anything else of the launch.
      yield* Effect.yieldNow;
      yield* reportStartedLaunch(hooks, executor.identity);

      // Interrupting the wait (the launch given up, or a failed guard below) stops it.
      const ready = ctx.verifyRunning
        ? launchStep(() => assertContainerRunning(ctx, containerId, containerName)).pipe(
            // Don't report a launch as done until the daemon's control socket is actually
            // accepting — otherwise the control plane reports "ready" before the socket binds
            // (the readiness TOCTOU that surfaced as intermittent "connection closed" in
            // harness.run()).
            Effect.andThen(
              adapterTry((signal) =>
                awaitControlSocketReady(
                  ctx,
                  containerId,
                  containerName,
                  controlScope ?? containerName,
                  signal,
                ),
              ),
            ),
          )
        : Effect.void;
      if (gate === undefined) {
        // Both settle; the readiness wait's own failure first, then the guard's.
        const readiness = yield* Effect.result(ready);
        const guard = yield* Effect.result(Fiber.join(guarded));
        if (Result.isFailure(readiness)) return yield* Effect.fail(readiness.failure);
        if (Result.isFailure(guard)) return yield* Effect.fail(guard.failure);
      } else {
        // Behind the gate nothing answers until the guard has run: a guard that fails ends the
        // launch with its own error at once, rather than after the readiness timeout as a socket
        // that never answered.
        const readiness = yield* Effect.forkChild(ready);
        yield* Fiber.join(guarded).pipe(Effect.onError(() => Fiber.interrupt(readiness)));
        yield* Fiber.join(readiness);
      }
      yield* Fiber.join(reached);
    }).pipe(Effect.onError(() => Fiber.interruptAll([reached, guarded])));

    // The endpoint is the daemon control target used by every control-plane session,
    // independent of whether the workspace also allows SSH access. Persisting it is what lets
    // API containers without a Docker CLI connect through the bind-mounted host Unix socket.
    const endpoint = resolveControlEndpoint(ctx, containerId, controlScope ?? containerName);

    // The daemon answers: from here a writer can run in the container. A capture-sourced
    // launch that fails past this point keeps the container (`launch-retention.ts`).
    return yield* completeReadyLaunch({
      blueprint: parsed.blueprint,
      identity: executor.identity,
      hooks,
      steps: Effect.gen(function* () {
        // Credential FILE injections happen only after the container is up (and, when
        // verification is enabled, after the readiness wait): a `docker exec` into it.
        const credentialFiles = parsed.credentialFiles ?? [];
        if (credentialFiles.length > 0) {
          yield* launchStep(() =>
            writeCredentialFiles(ctx, containerId, containerName, credentialFiles),
          );
        }
        return yield* adapterSync(() =>
          parseRuntimeAdapterLaunchResult({
            adapter: DOCKER_ADAPTER_ID,
            resourceId: containerId,
            reference: containerName,
            // "ready" (not "running"): the readiness probe above proved the control socket
            // accepts.
            status: "ready",
            endpoint,
            ...(controlScope === undefined ? {} : { controlScope }),
          }),
        );
      }),
      // Not capture-sourced: the caller's failure path removes what this launch created.
    });
  });
};

export const cleanupFailedLaunch = (
  ctx: DockerAdapterContext,
  containerName: string,
  acquisition: DockerContainerAcquisition | undefined,
  dockerService: DockerServiceProvision | undefined,
  egressNetwork: string | undefined,
  proxyLaunched = false,
): Effect.Effect<void> => {
  return Effect.gen(function* () {
    if (
      acquisition?.adopted === true ||
      (acquisition === undefined &&
        dockerService === undefined &&
        egressNetwork === undefined &&
        !proxyLaunched)
    ) {
      return;
    }

    const containerGone = yield* launchStep(async () => {
      const removedOwnedContainer =
        acquisition === undefined
          ? true
          : await removeContainerDefinitively(ctx, acquisition.containerId);
      return removedOwnedContainer && (await isContainerNameAbsent(ctx, containerName));
    }).pipe(Effect.orElseSucceed(() => false));
    if (!containerGone) return;

    // Keep the launch error and retain shared or unknown resources. Control directories are
    // never deleted online, even after confirmed container removal: a retry can already be
    // using them.
    if (dockerService !== undefined) {
      yield* launchStep(() => removeOwnedDockerServiceBestEffort(ctx, dockerService)).pipe(
        Effect.ignore,
      );
    }
    // The run's own network, once no container of the run is on it: what a launch failing
    // after `ensureEgressNetwork` left. Best effort, like the sidecar; the stop of the run
    // removes it too.
    if (proxyLaunched) {
      // The proxy and its networks, which hold this run's subnets.
      const proxies = ctx.proxies;
      if (proxies !== undefined) yield* proxies.remove(containerName).pipe(Effect.ignore);
    } else if (egressNetwork !== undefined && ctx.egress !== undefined) {
      yield* removeEgressNetwork(ctx, ctx.egress, containerName, launchStep).pipe(Effect.ignore);
    }
  });
};
