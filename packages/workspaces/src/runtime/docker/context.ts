/**
 * What every part of the Docker runtime adapter shares: its settings, read once from
 * `DockerRuntimeAdapterOptions`, and what it has learned of its Docker host since.
 */

import { join as joinPath } from "node:path";

import { type Cidr } from "../cidr.js";
import { type DaemonSentryConfig } from "../daemon-telemetry.js";
import { type DockerMemoryLimits, type DockerMemoryPolicy } from "../docker-memory-limits.js";
import {
  assertDockerVolumeConfiguration,
  dockerVolumeMountArgs,
  resolveDockerVolumeMount,
  type DockerVolumeMapping,
} from "../docker-volume-mounts.js";
import { EgressProxyOrchestrator } from "../egress-proxy-orchestrator.js";
import {
  createDefaultEventStreamOpener,
  createDockerCommandRunner,
  loadRuntimeCatalogFromDockerSocket,
  underCallSignal,
} from "./cli.js";
import {
  assertDockerContainerName,
  assertDockerNetworkName,
  DEFAULT_DOCKER_CAPTURE_STOP_GRACE_SECONDS,
  DEFAULT_DOCKER_CONTAINER_STOP_TIMEOUT_SECONDS,
  DEFAULT_DOCKER_SERVICE_IMAGE,
  DEFAULT_DOCKER_STOP_GRACE_SECONDS,
  DEFAULT_NETWORK_GUARD_IMAGE,
  DEFAULT_READINESS_TIMEOUT_MS,
} from "./config.js";
import type {
  DockerCommandRunner,
  DockerEventStreamOpener,
  DockerExecutorNetworkHooks,
  DockerRuntimeAdapterOptions,
  DockerRuntimeCatalogLoader,
  DockerWorkspaceEgressOptions,
} from "./types.js";

/** What the adapter has read of its Docker host, kept so the next launch need not read it again. */
export interface DockerHostCache {
  /** Whether the engine makes isolated internal bridges, once proved (`probeIsolatedGatewaySupport`). */
  isolatedGatewayProved: boolean;
  /** The Docker Engine's version, once read (`reversePathNetworkArgs`): a failed read is tried again. */
  engineVersionRead: string | undefined;
  /** Docker's namespace DNS servers and the host's detected public addresses, read lately. */
  dnsServersRead: { readonly at: number; readonly servers: ReadonlyArray<Cidr> } | undefined;
  hostAddressesRead: { readonly at: number; readonly addresses: ReadonlyArray<Cidr> } | undefined;
  /** The policy resolved against the host, once it has been: a failed read is tried again. */
  memoryLimitsResolved: DockerMemoryLimits | undefined;
}

export interface DockerAdapterContext {
  /** Every `docker` command, killed when the lifecycle call it runs for is interrupted. */
  readonly commandRunner: DockerCommandRunner;
  readonly runtimeCatalogLoader: DockerRuntimeCatalogLoader;
  readonly containerNamePrefix: string;
  readonly autoRemove: boolean;
  readonly verifyRunning: boolean;
  readonly dockerServiceImage: string;
  readonly networkGuardImage: string;
  readonly readinessTimeoutMs: number;
  readonly controlSocketHostDir: string | undefined;
  readonly mountAllowedStoreRoots: string | undefined;
  readonly volumeMappings: readonly DockerVolumeMapping[] | undefined;
  readonly workspaceNetwork: string | undefined;
  readonly registryMirrors: readonly string[];
  readonly registryMirrorContainer: string | undefined;
  readonly allowedStoreRoots: readonly string[];
  readonly eventStreamOpener: DockerEventStreamOpener;
  readonly stopGraceSeconds: number;
  readonly captureStopGraceSeconds: number;
  readonly containerStopTimeoutSeconds: number;
  readonly executorNetworks: DockerExecutorNetworkHooks | undefined;
  readonly memoryPolicy: DockerMemoryPolicy | undefined;
  readonly egress: DockerWorkspaceEgressOptions | undefined;
  readonly daemonTelemetry: DaemonSentryConfig | undefined;
  readonly proxies: EgressProxyOrchestrator | undefined;
  readonly cache: DockerHostCache;
}

/**
 * The adapter's settings from its options, defaults filled in. Throws on a configuration that can
 * never launch (a network or container name Docker would refuse, per-workspace egress beside a
 * shared network, an egress proxy without what it needs), so a worker fails at startup instead.
 */
export const makeDockerAdapterContext = (
  options: DockerRuntimeAdapterOptions,
): DockerAdapterContext => {
  const dockerSocketPath = options.dockerSocketPath ?? "/var/run/docker.sock";
  const commandRunner = underCallSignal(
    options.commandRunner ?? createDockerCommandRunner(dockerSocketPath),
  );
  const workspaceNetwork =
    options.workspaceNetwork === undefined
      ? undefined
      : assertDockerNetworkName(options.workspaceNetwork);
  if (options.egress !== undefined && options.workspaceNetwork !== undefined) {
    throw new Error(
      "SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS and SEALANT_DOCKER_WORKSPACE_NETWORK cannot both be set: a workspace on its own egress network never joins a shared one.",
    );
  }
  return {
    commandRunner,
    eventStreamOpener:
      options.eventStreamOpener ?? createDefaultEventStreamOpener(dockerSocketPath),
    runtimeCatalogLoader:
      options.runtimeCatalogLoader ?? (() => loadRuntimeCatalogFromDockerSocket(dockerSocketPath)),
    containerNamePrefix: options.containerNamePrefix ?? "sealant",
    autoRemove: options.autoRemove ?? false,
    verifyRunning: options.verifyRunning ?? true,
    dockerServiceImage: options.dockerServiceImage ?? DEFAULT_DOCKER_SERVICE_IMAGE,
    networkGuardImage: options.networkGuardImage ?? DEFAULT_NETWORK_GUARD_IMAGE,
    readinessTimeoutMs: options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS,
    stopGraceSeconds: options.stopGraceSeconds ?? DEFAULT_DOCKER_STOP_GRACE_SECONDS,
    captureStopGraceSeconds:
      options.captureStopGraceSeconds ?? DEFAULT_DOCKER_CAPTURE_STOP_GRACE_SECONDS,
    containerStopTimeoutSeconds:
      options.containerStopTimeoutSeconds ?? DEFAULT_DOCKER_CONTAINER_STOP_TIMEOUT_SECONDS,
    executorNetworks: options.executorNetworks,
    memoryPolicy: options.memory,
    controlSocketHostDir: options.controlSocketHostDir,
    mountAllowedStoreRoots: options.mountAllowedStoreRoots,
    volumeMappings: options.volumeMappings,
    workspaceNetwork,
    egress: options.egress,
    daemonTelemetry: options.daemonTelemetry,
    proxies: makeEgressProxies(options, commandRunner),
    registryMirrors: options.registryMirrors ?? [],
    registryMirrorContainer:
      options.registryMirrorContainer === undefined
        ? undefined
        : assertDockerContainerName(options.registryMirrorContainer),
    allowedStoreRoots:
      options.volumeMappings === undefined
        ? []
        : assertDockerVolumeConfiguration({
            mappings: options.volumeMappings,
            mountAllowedStoreRoots: options.mountAllowedStoreRoots,
            controlSocketHostDir: options.controlSocketHostDir,
          }),
    cache: {
      isolatedGatewayProved: false,
      engineVersionRead: undefined,
      dnsServersRead: undefined,
      hostAddressesRead: undefined,
      memoryLimitsResolved: undefined,
    },
  };
};

/** The egress proxies the adapter runs (`options.egressProxy`), or none when it is unset. */
const makeEgressProxies = (
  options: DockerRuntimeAdapterOptions,
  run: DockerCommandRunner,
): EgressProxyOrchestrator | undefined => {
  if (options.egressProxy === undefined) return undefined;
  const controlDir = options.controlSocketHostDir;
  const egress = options.egress;
  if (egress === undefined || controlDir === undefined) {
    throw new Error(
      "The egress proxy needs per-workspace egress (SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS) and the control socket directory (WORKSPACE_CONTROL_SOCKET_HOST_DIR).",
    );
  }
  const volumeMappings = options.volumeMappings;
  return new EgressProxyOrchestrator({
    run,
    subnets: egress.subnets,
    ...(options.egressProxy.image === undefined ? {} : { image: options.egressProxy.image }),
    ...(options.egressProxy.ownControlDirectory === undefined
      ? {}
      : { ownControlDirectory: options.egressProxy.ownControlDirectory }),
    controlDir,
    controlMountArgs: (proxyName) =>
      volumeMappings === undefined
        ? ["-v", `${joinPath(controlDir, proxyName)}:/run/sealant`]
        : [
            ...dockerVolumeMountArgs(
              resolveDockerVolumeMount(
                {
                  sourcePath: joinPath(controlDir, proxyName),
                  mountPath: "/run/sealant",
                  readOnly: false,
                  purpose: "launch-material",
                },
                volumeMappings,
              ),
            ),
          ],
    ...(egress.mirrors === undefined ? {} : { mirrors: egress.mirrors }),
    ...(options.egressProxy.telemetryHosts === undefined
      ? {}
      : { telemetryHosts: options.egressProxy.telemetryHosts }),
  });
};
