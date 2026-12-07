import {
  type ComputeNodesRepo,
  type ComputeNodeTunnelsRepo,
  type ControlPlaneEventBus,
  type ResourceDomainRepo,
  type ResourceInstanceRepo,
  type ResourceLinkRepo,
  ResourceNetworkRepo,
  type WorkspaceRuntimeInstanceRepo,
  type WorkspaceRuntimeRemainsRepo,
} from "@sealant/db";
import { logFailure } from "@sealant/observability";
import { createGitHubSourceIntegration } from "@sealant/source-integrations";
import {
  bakedImagesFromEnv,
  CloudflareRuntimeAdapter,
  cloudflareRuntimeConfigFromEnv,
  createHostDirectoryLaunchMaterialStager,
  createDefaultEventStreamOpener,
  createDockerCommandRunner,
  createDockerPipeRunner,
  createDockerWorkspaceImageBuilder,
  createKubernetesLaunchMaterialStager,
  createLiveKubernetesApi,
  createLiveKubernetesBuildApi,
  createLiveMicrovmImageApi,
  createS3MicrovmArtifactStore,
  daemonSentryConfigFromEnv,
  databaseHostVmDiskRecords,
  DockerRuntimeAdapter,
  dotfilesStagingRoot,
  formatMemoryBytes,
  hostVmDirectoryFor,
  HostVmRuntimeAdapter,
  HostVmStorage,
  liveControlChannel,
  K3sRuntimeAdapter,
  K8sRuntimeAdapter,
  kubernetesBuildConfigFromEnv,
  kubernetesRuntimeConfigFromEnv,
  KubernetesWorkspaceImageBuilder,
  loadMicrovmContextFiles,
  MicrovmRuntimeAdapter,
  microvmRuntimeConfigFromEnv,
  MicrovmWorkspaceImageBuilder,
  parseDockerEgressPolicy,
  parseDockerMemoryPolicy,
  parseDockerRegistryMirrors,
  parseDockerVolumeMappings,
  parseWorkspaceMirrorContainers,
  probeMacVmdHealth,
  processImagePlatform,
  type RuntimeAdapterLifecycle,
  SealantRuntime,
  workspaceEgressSubnets,
} from "@sealant/workspaces";
import { Effect, Layer, Option, type Scope } from "effect";

import { type WorkerCredentialCipher, WorkerSettings } from "../../../settings/service.js";
import { BoatLaunching } from "../../boat/launching/service.js";
import type { BoatRunSweeps } from "../../boat/run-sweeps/service.js";
import { fromPromise } from "../../sweep.js";
import * as WorkspaceResourcesLayer from "../resources/layer.js";
import { WorkspaceResources } from "../resources/service.js";
import {
  WorkspaceAssemblyError,
  assemblyStep,
  dockerImagePlatform,
  registryClientFor,
} from "../shared.js";
import * as WorkspaceTargetsLayer from "../targets/layer.js";
import { WorkspaceTargets } from "../targets/service.js";
import { WorkspaceRuntimes } from "./service.js";

/** What the adapters are built over: the disk records' rows, the control runtime. */
type AdapterServices = WorkspaceRuntimeInstanceRepo | WorkspaceRuntimeRemainsRepo | SealantRuntime;

export const make: Effect.Effect<
  WorkspaceRuntimes["Service"],
  WorkspaceAssemblyError,
  | WorkerSettings
  | AdapterServices
  | ResourceNetworkRepo
  | BoatLaunching
  | WorkspaceTargets
  | WorkspaceResources
  | Scope.Scope
> = Effect.gen(function* () {
  const env = yield* WorkerSettings;
  const targets = yield* WorkspaceTargets;
  const controlChannel = liveControlChannel(yield* SealantRuntime);
  const diskRecords = yield* databaseHostVmDiskRecords;

  // Where workspace daemons report (`SEALANTD_SENTRY_DSN`); unset, they export nothing.
  const daemonTelemetry = daemonSentryConfigFromEnv(env);
  // The images every workspace image copies sealant's binaries from: the pins, or the operator's.
  const images = bakedImagesFromEnv(env);
  yield* Effect.logInfo(
    daemonTelemetry === undefined
      ? "workspace daemon telemetry: off (no SEALANTD_SENTRY_DSN)"
      : `workspace daemon telemetry: to ${daemonTelemetry.host}`,
  );
  const registryClient = registryClientFor(env);
  const gitHubSourceIntegration = createGitHubSourceIntegration({
    apiBaseUrl: env.GITHUB_API_BASE_URL,
    ...(env.GITHUB_APP_ID === undefined ? {} : { appId: env.GITHUB_APP_ID }),
    ...(env.GITHUB_APP_PRIVATE_KEY === undefined ? {} : { privateKey: env.GITHUB_APP_PRIVATE_KEY }),
  });

  // Lambda MicroVMs: registered only when the build role (and the rest of the contract) is set.
  // The adapter and this worker's control connections share one endpoint-token cache. A MicroVM
  // boots no container image, so it is registered with a builder of its own: AWS's managed image
  // build, under a role that can read one artifacts prefix and nothing else. The recipe's files are
  // checked here, so a release without them stops the worker at start.
  const microvmConfig = microvmRuntimeConfigFromEnv(env);
  const microvmControl = targets.microvm;
  const microvm =
    microvmConfig === undefined || microvmControl === undefined
      ? undefined
      : yield* Effect.gen(function* () {
          const { api, tokens } = microvmControl;
          const imageApi = createLiveMicrovmImageApi({
            region: microvmConfig.region,
            accountArn: microvmConfig.build.roleArn,
          });
          const contextFiles = yield* assemblyStep(
            "The MicroVM image recipe's files are missing from this release.",
            () => loadMicrovmContextFiles(),
          );
          const runtime = {
            kind: "microvm" as const,
            adapter: new MicrovmRuntimeAdapter({
              config: microvmConfig,
              api,
              tokens,
              controlChannel,
            }),
            imageBuilder: new MicrovmWorkspaceImageBuilder({
              api: imageApi,
              images,
              artifacts: createS3MicrovmArtifactStore({
                region: microvmConfig.region,
                bucket: microvmConfig.build.artifactBucket,
              }),
              config: {
                baseImageArn: microvmConfig.build.baseImageArn,
                buildRoleArn: microvmConfig.build.roleArn,
                artifactPrefix: microvmConfig.build.artifactPrefix,
                memoryMiB: microvmConfig.build.memoryMiB,
                agentPort: microvmConfig.agentPort,
                logGroup: microvmConfig.build.logGroup,
                imageNamePrefix: microvmConfig.build.imageNamePrefix,
                dockerService: microvmConfig.dockerService,
                maxImages: microvmConfig.build.maxImages,
                pollIntervalMs: microvmConfig.build.pollIntervalMs,
                buildTimeoutMs: microvmConfig.build.timeoutMs,
              },
              readContextFile: contextFiles.read,
              contextDigest: contextFiles.digest,
            }),
          };
          return { imageApi, runtime, namePrefix: microvmConfig.build.imageNamePrefix };
        });

  // Kubernetes adapters exist only when the worker is configured for a cluster; a Docker worker
  // registers neither, so a blueprint asking for k8s gets a readable "unsupported-runtime".
  const kubernetesConfig = kubernetesRuntimeConfigFromEnv(env);
  const kubernetesAdapters =
    kubernetesConfig === undefined || targets.targetOptions.websocketTls === undefined
      ? []
      : (() => {
          const api = createLiveKubernetesApi({
            namespace: kubernetesConfig.namespace,
            ...(kubernetesConfig.kubeconfigPath === undefined
              ? {}
              : { kubeconfigPath: kubernetesConfig.kubeconfigPath }),
          });
          const shared = {
            config: kubernetesConfig,
            api,
            clientTls: targets.targetOptions.websocketTls,
            controlChannel,
          };
          return [new K8sRuntimeAdapter(shared), new K3sRuntimeAdapter(shared)];
        })();
  // Boot material is staged where the runtime reads it: a Kubernetes Secret, or a host directory
  // under the control-socket directory the Docker daemon's host shares with this worker.
  const launchMaterialStager =
    kubernetesConfig === undefined
      ? createHostDirectoryLaunchMaterialStager(
          dotfilesStagingRoot(env.WORKSPACE_CONTROL_SOCKET_HOST_DIR),
        )
      : createKubernetesLaunchMaterialStager(kubernetesConfig);
  // Kubernetes workers build images with a rootless BuildKit Job that pushes to the registry — no
  // Docker socket. Docker workers keep `docker build/save` + `docker load/tag/push`.
  const kubernetesBuildConfig = kubernetesBuildConfigFromEnv(env);
  const imageBuilder =
    kubernetesBuildConfig === undefined
      ? undefined
      : new KubernetesWorkspaceImageBuilder({
          config: kubernetesBuildConfig,
          images,
          // What the workspace Pods run on (kubernetesImagePlatform), in the same node pool.
          platform:
            kubernetesConfig?.imagePlatform ??
            env.SEALANT_WORKSPACE_IMAGE_PLATFORM ??
            processImagePlatform(),
          ...(kubernetesConfig === undefined
            ? {}
            : { nodeSelector: kubernetesConfig.nodeSelector }),
          api: createLiveKubernetesBuildApi({
            namespace: kubernetesBuildConfig.namespace,
            ...(kubernetesBuildConfig.kubeconfigPath === undefined
              ? {}
              : { kubeconfigPath: kubernetesBuildConfig.kubeconfigPath }),
          }),
          registryClient,
        });

  // The Docker adapter exists only where a Docker daemon does; on daemon-less deployments
  // (Kubernetes, hosted) DOCKER_RUNTIME_ENABLED=false keeps "docker" out of the adapter set so
  // selection answers with a readable "unsupported-runtime" instead of a failed socket call.
  const dockerVolumeMappings =
    env.SEALANT_DOCKER_VOLUME_MAPPINGS === undefined
      ? undefined
      : parseDockerVolumeMappings(env.SEALANT_DOCKER_VOLUME_MAPPINGS);
  const dockerRegistryMirrors =
    env.SEALANT_DOCKER_REGISTRY_MIRRORS === undefined
      ? undefined
      : parseDockerRegistryMirrors(env.SEALANT_DOCKER_REGISTRY_MIRRORS);
  const dockerMemory = parseDockerMemoryPolicy(env);
  const resourceNetwork = yield* ResourceNetworkRepo;
  // Per-workspace egress (Deliverable 0 of the workspace isolation plan): each Docker workspace on
  // its own network from sealant's subnet pool, behind the private-range guard. A malformed value
  // fails the start rather than run without a protection.
  const egressSubnets = env.DOCKER_RUNTIME_ENABLED
    ? env.SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS
    : undefined;
  const dockerEgress =
    egressSubnets === undefined
      ? undefined
      : yield* Effect.try({
          try: () => {
            const policy = parseDockerEgressPolicy({
              workspaceSubnets: egressSubnets,
              reachSubnets: env.SEALANT_RESOURCE_REACH_SUBNETS,
              resourceEgressSubnets: env.SEALANT_RESOURCE_EGRESS_SUBNETS,
              operatorAllowedPrivateEgress: env.SEALANT_OPERATOR_ALLOWED_PRIVATE_EGRESS,
              hostPublicIps: env.SEALANT_HOST_PUBLIC_IPS,
            });
            return {
              policy,
              subnets: workspaceEgressSubnets(resourceNetwork, policy.pool),
              ...(env.SEALANT_DOCKER_WORKSPACE_MIRROR_CONTAINERS === undefined
                ? {}
                : {
                    mirrors: parseWorkspaceMirrorContainers(
                      env.SEALANT_DOCKER_WORKSPACE_MIRROR_CONTAINERS,
                    ),
                  }),
            };
          },
          catch: (cause) =>
            new WorkspaceAssemblyError({
              message:
                cause instanceof Error
                  ? cause.message
                  : "The workspace egress policy is malformed.",
              cause,
            }),
        });

  // What this worker runs for Boat, from its settings (`boat-assembly.ts`): its runtime where it
  // launches Boat workspaces, and the adapter for the shared stop where it only holds their gateway.
  const boat = Option.getOrUndefined(yield* BoatLaunching);
  // Resource instances run on this worker's resource host: the Docker adapter tells their reach
  // about every executor it launches and removes.
  const resourceReconciler = Option.getOrUndefined(yield* WorkspaceResources);

  const dockerAdapters = !env.DOCKER_RUNTIME_ENABLED
    ? []
    : [
        new DockerRuntimeAdapter({
          dockerSocketPath: env.DOCKER_SOCKET_PATH,
          sshBindHost: env.DEFAULT_SSH_BIND_HOST,
          sshEndpointExposureStrategy: env.DEFAULT_SSH_ENDPOINT_EXPOSURE_STRATEGY,
          // §2.2: when set, workspaces expose their control socket on the host so the gateway
          // reaches them directly (unix://) and needs no Docker socket.
          ...(env.WORKSPACE_CONTROL_SOCKET_HOST_DIR === undefined
            ? {}
            : { controlSocketHostDir: env.WORKSPACE_CONTROL_SOCKET_HOST_DIR }),
          ...(env.SEALANT_MOUNT_ALLOWED_STORE_ROOTS === undefined
            ? {}
            : {
                mountAllowedStoreRoots: env.SEALANT_MOUNT_ALLOWED_STORE_ROOTS,
              }),
          ...(dockerVolumeMappings === undefined ? {} : { volumeMappings: dockerVolumeMappings }),
          ...(env.SEALANT_DOCKER_WORKSPACE_NETWORK === undefined
            ? {}
            : { workspaceNetwork: env.SEALANT_DOCKER_WORKSPACE_NETWORK }),
          ...(dockerRegistryMirrors === undefined
            ? {}
            : { registryMirrors: dockerRegistryMirrors }),
          ...(env.SEALANT_DOCKER_REGISTRY_MIRROR_CONTAINER === undefined
            ? {}
            : {
                registryMirrorContainer: env.SEALANT_DOCKER_REGISTRY_MIRROR_CONTAINER,
              }),
          ...(env.SEALANT_DOCKER_NETWORK_GUARD_IMAGE === undefined
            ? {}
            : { networkGuardImage: env.SEALANT_DOCKER_NETWORK_GUARD_IMAGE }),
          stopGraceSeconds: env.SEALANT_DOCKER_STOP_GRACE_SECONDS,
          captureStopGraceSeconds: env.SEALANT_DOCKER_CAPTURE_STOP_GRACE_SECONDS,
          containerStopTimeoutSeconds: env.SEALANT_DOCKER_CONTAINER_STOP_TIMEOUT_SECONDS,
          memory: dockerMemory,
          ...(daemonTelemetry === undefined ? {} : { daemonTelemetry }),
          ...(dockerEgress === undefined ? {} : { egress: dockerEgress }),
          // Proxy-backed workspaces (a restricted policy, a brokered secret) need both the egress
          // networks and the control directory; without them such a workspace is refused.
          ...(dockerEgress === undefined || env.WORKSPACE_CONTROL_SOCKET_HOST_DIR === undefined
            ? {}
            : {
                egressProxy: {
                  ...(env.SEALANT_EGRESS_PROXY_IMAGE === undefined
                    ? {}
                    : { image: env.SEALANT_EGRESS_PROXY_IMAGE }),
                  // A restricted workspace's daemon still reaches the deployment's Sentry.
                  ...(daemonTelemetry === undefined
                    ? {}
                    : { telemetryHosts: [daemonTelemetry.host] }),
                },
              }),
          ...(resourceReconciler === undefined
            ? {}
            : { executorNetworks: resourceReconciler.hooks }),
        }),
      ];

  // Every Docker launch that does not opt in runs the metadata guard's image: pull it now, so a
  // host that cannot reach it says so in this log at startup instead of at the first session.
  for (const adapter of dockerAdapters) {
    yield* fromPromise("docker_memory_limits", () => adapter.memoryLimits()).pipe(
      Effect.flatMap(({ workspace, service }) =>
        Effect.logInfo("Workspace memory limits").pipe(
          Effect.annotateLogs({
            workspace: workspace === undefined ? "none" : formatMemoryBytes(workspace),
            dockerService: service === undefined ? "none" : formatMemoryBytes(service),
          }),
        ),
      ),
      Effect.catch((error) => Effect.logWarning("Workspace memory limits unreadable", error)),
      logFailure("Workspace memory limits check failed"),
      Effect.forkScoped,
    );
    yield* fromPromise("docker_network_guard", () => adapter.prepareNetworkGuard()).pipe(
      Effect.flatMap(({ image, pulled }) =>
        Effect.logInfo("Cloud metadata guard image ready").pipe(
          Effect.annotateLogs({ image, pulled }),
        ),
      ),
      Effect.catch((error) => Effect.logError("Cloud metadata guard image unavailable", error)),
      logFailure("Cloud metadata guard image check failed"),
      Effect.forkScoped,
    );
  }

  // Host VM workspaces (each its own microVM on this host's KVM, `host-vm`): every one boots behind
  // its own egress proxy, on the Docker adapter's orchestrator, so they share its subnet pool and
  // the proxies' lease and revocation sweep below. The worker env refuses a host VM configuration
  // without the egress networks, the control directory or the credential key.
  const hostVmAssembly = yield* Effect.gen(function* () {
    const imagesDir = env.SEALANT_HOST_VM_IMAGE_DIR;
    const dataDir = env.SEALANT_HOST_VM_DATA_DIR;
    if (imagesDir === undefined || dataDir === undefined) return undefined;
    const docker = dockerAdapters[0];
    const proxies = docker?.egressProxies;
    const controlDir = env.WORKSPACE_CONTROL_SOCKET_HOST_DIR;
    if (docker === undefined || proxies === undefined || controlDir === undefined) {
      return yield* new WorkspaceAssemblyError({
        message:
          "Host VM workspaces boot only behind an egress proxy, and this worker runs none: they need DOCKER_RUNTIME_ENABLED, SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS and WORKSPACE_CONTROL_SOCKET_HOST_DIR.",
      });
    }
    const commandRunner = createDockerCommandRunner(env.DOCKER_SOCKET_PATH);
    const mappings = dockerVolumeMappings ?? [];
    const macVmd =
      env.SEALANT_HOST_VM_BACKEND === "mac-vmd" &&
      env.SEALANT_MAC_VMD_PORT !== undefined &&
      env.SEALANT_MAC_VMD_TOKEN_FILE !== undefined &&
      env.SEALANT_MAC_VMD_TOKEN_HOST_PATH !== undefined
        ? {
            host: env.SEALANT_MAC_VMD_HOST,
            port: env.SEALANT_MAC_VMD_PORT,
            tokenPath: env.SEALANT_MAC_VMD_TOKEN_FILE,
            tokenHostPath: env.SEALANT_MAC_VMD_TOKEN_HOST_PATH,
            vmdLinkNetwork: env.SEALANT_MAC_VMD_NETWORK,
          }
        : undefined;
    const hostVmMappings = [
      ...mappings,
      ...(env.SEALANT_HOST_VM_IMAGE_HOST_PATH === undefined
        ? []
        : [
            {
              logicalRoot: imagesDir,
              hostPath: env.SEALANT_HOST_VM_IMAGE_HOST_PATH,
            },
          ]),
      ...(env.SEALANT_HOST_VM_DATA_HOST_PATH === undefined
        ? []
        : [
            {
              logicalRoot: dataDir,
              hostPath: env.SEALANT_HOST_VM_DATA_HOST_PATH,
            },
          ]),
    ];
    const storage = new HostVmStorage({
      imagesDir: hostVmDirectoryFor(imagesDir, hostVmMappings),
      dataDir: hostVmDirectoryFor(dataDir, hostVmMappings),
      controlDir: hostVmDirectoryFor(controlDir, mappings),
      commandRunner,
      pipeRunner: createDockerPipeRunner(env.DOCKER_SOCKET_PATH),
      ...(macVmd === undefined
        ? {}
        : {
            requireDataSentinel: true,
            freeBytes: async () => (await probeMacVmdHealth(macVmd)).diskAvailableImportantBytes,
          }),
      ...(env.SEALANT_VM_DISK_TOOLS_IMAGE === undefined
        ? {}
        : { toolsImage: env.SEALANT_VM_DISK_TOOLS_IMAGE }),
    });
    const adapter = new HostVmRuntimeAdapter({
      storage,
      diskRecords,
      controlChannel,
      commandRunner,
      ...(env.SEALANT_VM_RUNNER_IMAGE === undefined
        ? {}
        : { runnerImage: env.SEALANT_VM_RUNNER_IMAGE }),
      ...(macVmd === undefined ? {} : { macVmd }),
      egressProxy: { proxies, hostPolicy: () => docker.egressHostPolicy() },
      ...(daemonTelemetry === undefined ? {} : { daemonTelemetry }),
      memory: dockerMemory,
      eventStreamOpener: createDefaultEventStreamOpener(env.DOCKER_SOCKET_PATH),
    });
    // The guest runs its own dockerd: the image carries the engine, from the release's pinned
    // installer (the one MicroVM images use).
    const downloadScript = yield* assemblyStep(
      "The host VM image recipe's files are missing from this release.",
      async () => (await loadMicrovmContextFiles()).read("download-docker.sh"),
    );
    return { adapter, commandRunner, imagesDir, dataDir, downloadScript };
  });

  // Cloudflare: registered only when the bridge Worker is configured (URL + token pair).
  const cloudflareConfig = cloudflareRuntimeConfigFromEnv(env);
  const cloudflareAdapters =
    cloudflareConfig === undefined
      ? []
      : [new CloudflareRuntimeAdapter({ config: cloudflareConfig })];

  const containerAdapters = [...dockerAdapters, ...kubernetesAdapters, ...cloudflareAdapters];

  // Every runtime is registered with the builder of the image it boots
  // (docs/workspace-image-builders-design.md, D1). The container runtimes share one: the BuildKit
  // Job where a build namespace is configured, the host's Docker otherwise. It is made only where
  // one of them is registered, so a MicroVM-only worker needs no Docker and no registry to build.
  const dockerBuilder = (guestDocker?: { readonly downloadScript: Uint8Array }) =>
    Effect.map(
      env.SEALANT_WORKSPACE_IMAGE_PLATFORM === undefined
        ? dockerImagePlatform
        : Effect.succeed(env.SEALANT_WORKSPACE_IMAGE_PLATFORM),
      (platform) =>
        createDockerWorkspaceImageBuilder({
          registryClient,
          platform,
          images,
          stallTimeoutMs: env.WORKSPACE_IMAGE_BUILD_STALL_MS,
          ...(env.WORKSPACE_IMAGE_BUILD_CACHE_DIR === undefined
            ? {}
            : { cacheDirectory: env.WORKSPACE_IMAGE_BUILD_CACHE_DIR }),
          ...(guestDocker === undefined ? {} : { guestDocker }),
        }),
    );
  const containerImageBuilder =
    containerAdapters.length === 0 ? undefined : (imageBuilder ?? (yield* dockerBuilder()));
  // A host VM boots the same OCI image, built on this Docker host with the guest's own engine when
  // its blueprint turns Docker on.
  const hostVmImageBuilder =
    hostVmAssembly === undefined
      ? undefined
      : (imageBuilder ??
        (yield* dockerBuilder({
          downloadScript: hostVmAssembly.downloadScript,
        })));
  const pairedNodeImageBuilder =
    targets.pairedNode === undefined
      ? undefined
      : (containerImageBuilder ?? imageBuilder ?? (yield* dockerBuilder()));
  const runtimes = [
    ...(containerImageBuilder === undefined
      ? []
      : containerAdapters.map((adapter) => ({
          kind: "oci" as const,
          adapter,
          imageBuilder: containerImageBuilder,
        }))),
    ...(targets.pairedNode === undefined || pairedNodeImageBuilder === undefined
      ? []
      : [
          {
            kind: "oci" as const,
            adapter: targets.pairedNode.adapter,
            imageBuilder: pairedNodeImageBuilder,
          },
        ]),
    ...(hostVmAssembly === undefined || hostVmImageBuilder === undefined
      ? []
      : [
          {
            kind: "oci" as const,
            adapter: hostVmAssembly.adapter,
            imageBuilder: hostVmImageBuilder,
          },
        ]),
    ...(microvm === undefined ? [] : [microvm.runtime]),
    ...(boat?.registration === undefined ? [] : [boat.registration]),
  ];
  // A worker that holds Boat's resource gateway and does not launch Boat workspaces still ends
  // them: only it can release their tunnels.
  const runtimeAdapters: readonly RuntimeAdapterLifecycle[] = [
    ...runtimes.map((runtime) => runtime.adapter),
    ...(boat?.registration === undefined && boat?.lifecycle !== undefined ? [boat.lifecycle] : []),
  ];

  return WorkspaceRuntimes.of({
    runtimes,
    runtimeAdapters,
    registryClient,
    gitHubSourceIntegration,
    launchMaterialStager,
    kubernetesAdapter: kubernetesAdapters[0],
    egressProxies: dockerAdapters.flatMap((adapter) =>
      adapter.egressProxies === undefined ? [] : [adapter.egressProxies],
    ),
    hostVm: hostVmAssembly,
    microvmImages:
      microvm === undefined ? undefined : { api: microvm.imageApi, namePrefix: microvm.namePrefix },
  });
});

/** Open on its targets and resources, for an assembly that brings its own. */
export const layerNoDeps: Layer.Layer<
  WorkspaceRuntimes,
  WorkspaceAssemblyError,
  | WorkerSettings
  | AdapterServices
  | ResourceNetworkRepo
  | BoatLaunching
  | WorkspaceTargets
  | WorkspaceResources
> = Layer.effect(WorkspaceRuntimes, make);

/** Owns its targets and the resource reconciler; the root supplies settings, repositories and Boat. */
export const layer: Layer.Layer<
  WorkspaceRuntimes,
  WorkspaceAssemblyError,
  | WorkerSettings
  | WorkerCredentialCipher
  | AdapterServices
  | ComputeNodesRepo
  | ComputeNodeTunnelsRepo
  | ControlPlaneEventBus
  | ResourceInstanceRepo
  | ResourceLinkRepo
  | ResourceNetworkRepo
  | ResourceDomainRepo
  | BoatLaunching
  | BoatRunSweeps
> = layerNoDeps.pipe(
  Layer.provide(Layer.merge(WorkspaceTargetsLayer.layer, WorkspaceResourcesLayer.layer)),
);
