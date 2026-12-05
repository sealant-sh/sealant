/**
 * The workspace worker: what it runs workspaces on (the assembly), the job consumers that act on
 * the queue, and the sweeps that converge what the consumers left. Each is a layer of the worker's
 * root (`worker-layer.ts`), so their lifecycles are their scopes:
 *
 * - {@link WorkspaceAssembly} builds the runtime adapters over the worker's resource host
 *   (`resource-host.ts`) and its Boat (`boat-assembly.ts`), two layers below it.
 * - {@link ConsumersLayer} and {@link SweepsLayer} depend on it, so they are released first: every
 *   consumer stops fetching at once and waits for the delivery in hand, and every sweep is
 *   interrupted, before the assembly goes, and Boat only after it (a handler in flight reaches Boat
 *   for launches, stops and drains).
 */
import { randomUUID } from "node:crypto";

import type { CredentialCipherService } from "@sealant/credentials";
import {
  type DB,
  ResourceDomainRepo,
  ResourceInstanceRepo,
  SealantDB,
  WorkspaceEgressRepo,
  ResourceLinkRepo,
  ResourceNetworkRepo,
} from "@sealant/db";
import {
  consumeScoped,
  type JobQueue,
  type JobQueueConsumer,
  type JobQueueConsumerStartError,
} from "@sealant/jobs";
import { logFailure } from "@sealant/observability";
import { createGitHubSourceIntegration } from "@sealant/source-integrations";
import { deleteExpiredRunRecords } from "@sealant/telemetry";
import type { WorkerEnv } from "@sealant/validators/env";
import {
  BOAT_RESOURCE_PASS,
  boatAllocationObligations,
  boatConnectMaterial,
  boatConvergenceObligations,
  boatDrainConnectMaterial,
  boatKeptReports,
  boatResourceObligations,
  type BoatSharedStop,
  type CaptureDrainLedger,
  type CaptureDrainSettings,
  CloudflareRuntimeAdapter,
  cloudflareRuntimeConfigFromEnv,
  consumeBoatResourceLinkJobs,
  consumeRunExecJobs,
  consumeWorkspaceBuildJobs,
  consumeWorkspaceLifecycleJobs,
  createDefaultEventStreamOpener,
  createDockerCommandRunner,
  createDockerPipeRunner,
  createDockerWorkspaceImageBuilder,
  createKubernetesLaunchMaterialStager,
  createLiveKubernetesApi,
  createLiveKubernetesBuildApi,
  createLiveMicrovmApi,
  createLiveMicrovmImageApi,
  createLocalDockerImageStore,
  createS3MicrovmArtifactStore,
  createZotRegistryClient,
  daemonSentryConfigFromEnv,
  databaseCaptureDrainLedger,
  databaseHostVmDiskRecords,
  DEFAULT_CAPTURE_DRAIN_SETTINGS,
  dockerDaemonImagePlatform,
  DockerRuntimeAdapter,
  EGRESS_PROXY_HEARTBEAT_MS,
  formatMemoryBytes,
  hostVmDirectoryFor,
  HostVmRuntimeAdapter,
  HostVmStorage,
  K3sRuntimeAdapter,
  K8sRuntimeAdapter,
  kubernetesBuildConfigFromEnv,
  kubernetesRuntimeConfigFromEnv,
  KubernetesWorkspaceImageBuilder,
  loadMicrovmContextFiles,
  makeResourceReconciler,
  MicrovmEndpointTokens,
  MicrovmRuntimeAdapter,
  microvmRuntimeConfigFromEnv,
  MicrovmWorkspaceImageBuilder,
  notifyingRetention,
  parseDockerEgressPolicy,
  parseDockerMemoryPolicy,
  parseDockerRegistryMirrors,
  parseDockerVolumeMappings,
  parseWorkspaceMirrorContainers,
  type PlacementSweepBackoff,
  preserveBeforeDeadlineEffect,
  probeMacVmdHealth,
  processImagePlatform,
  processWorkspaceBuildJobEffect,
  processWorkspaceStopEffect,
  type ProcessWorkspaceStopEffectOptions,
  reapExpiredWorkspacesEffect,
  reapHostVmBaseImagesEffect,
  reapOrphanedKubernetesResourcesEffect,
  reapStaleWorkspaceBuildJobsEffect,
  reapWorkspaceImagesEffect,
  reconcileRuntimeExitsEffect,
  recoverRetainedExecutorsEffect,
  type RegistryClient,
  runBuildkitCommand,
  type RuntimeAdapterId,
  type RuntimeAdapterLifecycle,
  sweepCredentialPlacements,
  sweepEgressProxies,
  publishRunExecWakeUp,
  sweepRunExecJobRows,
  sweepStaleBuildContexts,
  targetDerivationOptionsFromEnv,
  UnsupportedImagePlatformError,
  watchRuntimeExitsEffect,
  workspaceEgressSubnets,
  type WorkspaceStopOutcome,
  type LaunchStopRequest,
  type WorkspaceStopProcessingError,
  publishWorkspaceBuildJobRequested,
  workspaceBuildJobRequestedMessageKind,
} from "@sealant/workspaces";
import {
  Clock,
  Context,
  Duration,
  Effect,
  FiberSet,
  Layer,
  Option,
  Queue,
  Schedule,
  Schema,
  type Scope,
  Semaphore,
  type Tracer,
} from "effect";

import type { WorkerServices } from "../data-access.js";
import { WorkerCredentialCipher, WorkerSettings } from "../settings.js";
import { type BoatAssembly, BoatWorker, type BoatWorkerStack } from "./boat-assembly.js";
import { boundLifecycleStop } from "./lifecycle-stop.js";
import { processRunExecDispatchEffect, processRunExecJobEffect } from "./process-run-exec-job.js";
import { reapStrandedRunsEffect } from "./reap-stranded-runs.js";
import {
  ANTIGRAVITY_SESSION_REFRESH_INTERVAL_MS,
  refreshAntigravitySessionCredentials,
} from "./refresh-antigravity-sessions.js";
import {
  CLAUDE_SESSION_REFRESH_INTERVAL_MS,
  refreshClaudeSessionCredentials,
} from "./refresh-claude-sessions.js";
import {
  CODEX_SESSION_REFRESH_INTERVAL_MS,
  refreshCodexSessionCredentials,
} from "./refresh-codex-sessions.js";
import * as ResourceHostModule from "./resource-host.js";
import { ResourceHost } from "./resource-host.js";
import { fromPromise, observedPass, sweep } from "./sweep.js";

// Build scratch older than this is a leftover, never a build in flight.
const STALE_BUILD_CONTEXT_AGE_MS = 6 * 60 * 60 * 1000;
const IMAGE_RETENTION_BOOT_DELAY = Duration.seconds(30);
/** Run-record retention runs hourly, its first pass five minutes after boot. */
const RECORD_RETENTION_BOOT_DELAY = Duration.minutes(5);
const RECORD_RETENTION_INTERVAL = Duration.hours(1);
/**
 * The stranded-run reaper's pause between passes: well inside a run's lease (`RUN_EXEC_LEASE`), so
 * a lost worker's run is failed within about a lease and a half of its last renewal.
 */
const STRANDED_RUN_REAPER_INTERVAL = Duration.seconds(30);
/** The run-exec job sweep runs hourly, its first pass a minute after boot. */
const RUN_EXEC_JOB_SWEEP_BOOT_DELAY = Duration.minutes(1);
const RUN_EXEC_JOB_SWEEP_INTERVAL = Duration.hours(1);
/**
 * How many retained-executor recovery sweeps may run at once (review 9 #8). Each executor's
 * attempt holds its own recovery claim, so overlapping sweeps never recover one executor twice.
 */
const MAX_OVERLAPPING_RECOVERY_SWEEPS = 4;
// A lifecycle stop waits this long on a capture queue, inside the queue's 15-minute active
// window; a drain that needs longer is finished by the reaper (the stop intent is durable).
const LIFECYCLE_STOP_DRAIN_BUDGET_MS = 10 * 60 * 1000;
/**
 * How long a stop of a retained launch, or one Boat's convergence sweep asks for, waits on one
 * executor's capture queue (the expiry reaper's own budget per executor).
 */
const RETAINED_LAUNCH_DRAIN_BUDGET_MS = 60_000;
const BOAT_SWEEP_INTERVAL = Duration.seconds(30);
const BOAT_LAUNCH_REPORT_INTERVAL = Duration.minutes(1);
const BOAT_KEY_REFRESH_INTERVAL = Duration.hours(1);
const BOAT_IMAGE_RETENTION_BOOT_DELAY = Duration.minutes(1);
const PLACEMENT_SWEEP_INTERVAL = Duration.seconds(30);

/** The workspace worker could not be assembled from its settings (a refusal, not a blip). */
export class WorkspaceAssemblyError extends Schema.TaggedError<WorkspaceAssemblyError>()(
  "WorkspaceAssemblyError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/** The Docker daemon did not answer what it builds for (it may still be starting). */
class DockerPlatformUnreadError extends Schema.TaggedError<DockerPlatformUnreadError>()(
  "DockerPlatformUnreadError",
  { cause: Schema.Defect() },
) {}

const assemblyStep = <A>(message: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof UnsupportedImagePlatformError
        ? new WorkspaceAssemblyError({ message: cause.message, cause })
        : new WorkspaceAssemblyError({ message, cause }),
  });

/** A stop's options without the drain, which each caller sets with its own budget and label. */
type StopOptions = Omit<ProcessWorkspaceStopEffectOptions, "captureDrain">;

export interface WorkspaceAssemblyShape {
  readonly db: DB;
  readonly credentialCipher: CredentialCipherService | undefined;
  /** Every registered runtime, each with the builder of the image it boots. */
  readonly runtimes: Parameters<typeof processWorkspaceBuildJobEffect>[0]["runtimes"];
  /** Every runtime's adapter, for the paths that stop, inspect and recover executors. */
  readonly runtimeAdapters: readonly RuntimeAdapterLifecycle[];
  readonly registryClient: RegistryClient;
  readonly gitHubSourceIntegration: ReturnType<typeof createGitHubSourceIntegration>;
  readonly launchMaterialStager:
    | ReturnType<typeof createKubernetesLaunchMaterialStager>
    | undefined;
  /** How exec jobs and the telemetry worker reach a run's daemon. */
  readonly targetOptions: ReturnType<typeof targetDerivationOptionsFromEnv>;
  /** How this worker's own drains reach a daemon that is stopping or never became ready. */
  readonly drainTargetOptions: ReturnType<typeof targetDerivationOptionsFromEnv>;
  readonly captureDrain: {
    readonly ledger: CaptureDrainLedger;
    readonly settings: CaptureDrainSettings;
  };
  /** Executors recorded retained since the recovery sweep last looked: each asks for a sweep. */
  readonly retained: Queue.Dequeue<string>;
  readonly boat: BoatAssembly | undefined;
  readonly resourceReconciler: ReturnType<typeof makeResourceReconciler> | undefined;
  readonly kubernetesAdapter: K8sRuntimeAdapter | undefined;
  readonly egressProxies: ReadonlyArray<NonNullable<DockerRuntimeAdapter["egressProxies"]>>;
  readonly hostVm:
    | {
        readonly imagesDir: string;
        readonly dataDir: string;
        readonly commandRunner: ReturnType<typeof createDockerCommandRunner>;
      }
    | undefined;
  readonly microvmImages:
    | {
        readonly api: ReturnType<typeof createLiveMicrovmImageApi>;
        readonly namePrefix: string;
      }
    | undefined;
  /** Stops a Boat launch that failed after its VM was created, at once, beside the sweeps. */
  readonly onLaunchRetained: (runId: string, adapter: RuntimeAdapterId) => void;
  /** Makes a stop requested while a launch had no executor yet, once the launch records one. */
  readonly onLaunchStopRequested: (request: LaunchStopRequest) => void;
  /** The shared stop, with the drain budget and label of the path that asks for it. */
  readonly stop: (
    options: StopOptions,
    drain: { readonly budgetMs: number; readonly label: string },
    parentSpan?: Tracer.AnySpan,
  ) => Effect.Effect<WorkspaceStopOutcome, WorkspaceStopProcessingError, WorkerServices>;
}

export class WorkspaceAssembly extends Context.Service<WorkspaceAssembly, WorkspaceAssemblyShape>()(
  "@sealant/worker/workers/workspaces/WorkspaceAssembly",
) {}

/**
 * What this worker's Docker daemon builds for. A daemon that does not answer yet (it is still
 * starting) leaves the worker's own architecture, which is the daemon's wherever the two share a
 * host; one that answers with an architecture images are not built for stops the worker.
 */
const dockerImagePlatform = Effect.tryPromise({
  try: () => dockerDaemonImagePlatform(runBuildkitCommand),
  catch: (cause) =>
    cause instanceof UnsupportedImagePlatformError
      ? new WorkspaceAssemblyError({ message: cause.message, cause })
      : new DockerPlatformUnreadError({ cause }),
}).pipe(
  Effect.catchTag("DockerPlatformUnreadError", ({ cause }) =>
    Effect.logWarning(
      "The Docker daemon did not name its architecture; workspace images are built for this machine's",
      cause,
    ).pipe(Effect.as(processImagePlatform())),
  ),
);

const registryClientFor = (env: WorkerEnv): RegistryClient =>
  // Image store: the local Docker Engine unless a registry is configured. Single-host installs
  // build, tag, and launch on one daemon; Kubernetes installs must push to a registry (BuildKit
  // and kubelet are different machines), which `kubernetesBuildConfigFromEnv` enforces below.
  env.REGISTRY_BASE_URL === undefined
    ? createLocalDockerImageStore()
    : createZotRegistryClient({
        baseUrl: env.REGISTRY_BASE_URL,
        ...(env.REGISTRY_PUSH_REGISTRY === undefined
          ? {}
          : { pushRegistry: env.REGISTRY_PUSH_REGISTRY }),
        ...(env.REGISTRY_USERNAME === undefined ? {} : { username: env.REGISTRY_USERNAME }),
        ...(env.REGISTRY_PASSWORD === undefined ? {} : { password: env.REGISTRY_PASSWORD }),
      });

const captureDrainSettingsFor = (env: WorkerEnv): CaptureDrainSettings => ({
  ...DEFAULT_CAPTURE_DRAIN_SETTINGS,
  pollIntervalMs: env.WORKSPACE_CAPTURE_DRAIN_POLL_INTERVAL_MS,
  stallWindowMs: env.WORKSPACE_CAPTURE_DRAIN_STALL_WINDOW_MS,
  unreachableWindowMs: env.WORKSPACE_CAPTURE_DRAIN_UNREACHABLE_WINDOW_MS,
  requestTimeoutMs: env.WORKSPACE_CAPTURE_DRAIN_REQUEST_TIMEOUT_MS,
  ...(env.WORKSPACE_CAPTURE_DRAIN_FINAL_DEADLINE_MS === undefined
    ? {}
    : { finalFlushDeadlineMs: env.WORKSPACE_CAPTURE_DRAIN_FINAL_DEADLINE_MS }),
  finalFlushGraceMs: env.WORKSPACE_CAPTURE_DRAIN_FINAL_GRACE_MS,
  leaseMs: env.WORKSPACE_CAPTURE_DRAIN_LEASE_MS,
});

const makeAssembly: Effect.Effect<
  WorkspaceAssemblyShape,
  WorkspaceAssemblyError,
  | WorkerSettings
  | WorkerCredentialCipher
  | SealantDB
  | ResourceInstanceRepo
  | ResourceLinkRepo
  | ResourceNetworkRepo
  | ResourceDomainRepo
  | WorkerServices
  | BoatWorker
  | ResourceHost
  | Scope.Scope
> = Effect.gen(function* () {
  const env = yield* WorkerSettings;
  const db = yield* SealantDB;
  const credentialCipher = Option.getOrUndefined(yield* WorkerCredentialCipher);

  // Where workspace daemons report (`SEALANTD_SENTRY_DSN`); unset, they export nothing.
  const daemonTelemetry = daemonSentryConfigFromEnv(process.env);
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
  const microvm =
    microvmConfig === undefined
      ? undefined
      : yield* Effect.gen(function* () {
          const api = createLiveMicrovmApi({ region: microvmConfig.region });
          const tokens = new MicrovmEndpointTokens({
            api,
            port: microvmConfig.agentPort,
            ttlMinutes: microvmConfig.endpointTokenTtlMinutes,
            refreshMarginMs: microvmConfig.endpointTokenRefreshMarginMs,
            webSocketAuth: microvmConfig.endpointWebSocketAuth,
          });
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
            }),
            imageBuilder: new MicrovmWorkspaceImageBuilder({
              api: imageApi,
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
          return {
            tokens,
            imageApi,
            runtime,
            namePrefix: microvmConfig.build.imageNamePrefix,
          };
        });

  // How this worker reaches each runtime family: nothing extra for Docker, client mTLS for
  // Kubernetes (sealantd's secure WebSocket frontend), a bearer token for Cloudflare, and the
  // bearer token plus minted endpoint tokens for MicroVMs.
  const baseTargetOptions = targetDerivationOptionsFromEnv(env, microvm?.tokens);

  // Kubernetes adapters exist only when the worker is configured for a cluster; a Docker worker
  // registers neither, so a blueprint asking for k8s gets a readable "unsupported-runtime".
  const kubernetesConfig = kubernetesRuntimeConfigFromEnv(env);
  const kubernetesAdapters =
    kubernetesConfig === undefined || baseTargetOptions.websocketTls === undefined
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
            clientTls: baseTargetOptions.websocketTls,
          };
          return [new K8sRuntimeAdapter(shared), new K3sRuntimeAdapter(shared)];
        })();
  const launchMaterialStager =
    kubernetesConfig === undefined
      ? undefined
      : createKubernetesLaunchMaterialStager(kubernetesConfig);
  // Kubernetes workers build images with a rootless BuildKit Job that pushes to the registry — no
  // Docker socket. Docker workers keep `docker build/save` + `docker load/tag/push`.
  const kubernetesBuildConfig = kubernetesBuildConfigFromEnv(env);
  const imageBuilder =
    kubernetesBuildConfig === undefined
      ? undefined
      : new KubernetesWorkspaceImageBuilder({
          config: kubernetesBuildConfig,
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
  const resourceInstances = yield* ResourceInstanceRepo;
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

  // What this worker runs for Boat, from its settings (`boat-assembly.ts`): the adapter where the
  // state directory is set, with a resource gateway or without one, with an env key or stored keys
  // only. It is a layer below this one: released after every consumer and sweep that reaches it,
  // which depend on this layer.
  const boat = Option.getOrUndefined(yield* BoatWorker);

  // Resource instances (Mend ADR 0019) run on this worker's resource host: the adapter tells their
  // reach about every executor it launches and removes, and a sweep below keeps them at their
  // rows. Boat runs of every account reach them through this worker's gateway too.
  const resourceHost = Option.getOrUndefined(yield* ResourceHost);
  const resourceReconciler =
    resourceHost === undefined
      ? undefined
      : makeResourceReconciler({
          repo: resourceInstances,
          links: yield* ResourceLinkRepo,
          network: resourceNetwork,
          budgets: yield* ResourceDomainRepo,
          runtime: resourceHost.runtime,
          externalReach: async () => (boat?.reach === undefined ? [] : boat.reach()),
        });

  const targetOptions = {
    ...baseTargetOptions,
    ...(boat?.control === undefined
      ? {}
      : { boatConnectMaterial: boatConnectMaterial(boat.control) }),
  };
  // How this worker's own drains reach a Boat daemon: a stop, a reaper, the recovery sweep and the
  // exit reconciler ask a run that is stopping, or never became ready, for its FINAL flush, which
  // `targetOptions` refuses to open. Exec jobs and the telemetry worker keep `targetOptions`.
  const drainTargetOptions = {
    ...baseTargetOptions,
    ...(boat?.control === undefined
      ? {}
      : {
          boatConnectMaterial: boatDrainConnectMaterial(boat.control),
          // A launch that failed before its control URL was recorded left a VM to drain too.
          boatEndpointOptional: true,
        }),
  };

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
      diskRecords: databaseHostVmDiskRecords(db),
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
  const runtimes = [
    ...(containerImageBuilder === undefined
      ? []
      : containerAdapters.map((adapter) => ({
          kind: "oci" as const,
          adapter,
          imageBuilder: containerImageBuilder,
        }))),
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

  // Drain before stop (no loss of work product): one durable ledger (`workspace_capture_drains`)
  // shared by every path that can tear a capture-sourced runtime down (lifecycle stop, reapers,
  // exit reconciler, deadline sweep) in every worker process, so a drain spans ticks and workers
  // and never runs twice at once. The owner is this process: a restarted worker waits out its
  // predecessor's lease rather than share a drain with it. Every executor recorded retained asks
  // the recovery sweep for a pass at once: its first attempt follows its exit within seconds, while
  // the session that owns it still honours its capture token.
  const retained = yield* Queue.unbounded<string>();
  const captureDrain = {
    ledger: notifyingRetention(
      databaseCaptureDrainLedger({
        db,
        owner: `${env.WORKER_ID}:${String(process.pid)}:${randomUUID()}`,
        leaseMs: env.WORKSPACE_CAPTURE_DRAIN_LEASE_MS,
      }),
      (runId) => {
        Queue.offerUnsafe(retained, runId);
      },
    ),
    settings: captureDrainSettingsFor(env),
  };

  const stop: WorkspaceAssemblyShape["stop"] = (options, drain, parentSpan) => {
    const program = processWorkspaceStopEffect({
      ...options,
      captureDrain: {
        ...captureDrain,
        budgetMs: drain.budgetMs,
        label: drain.label,
      },
    });
    return parentSpan === undefined
      ? program.pipe(
          Effect.withSpan("sealant.workspace.stop", {
            root: true,
            attributes: { "sealant.run_id": options.runId },
          }),
        )
      : Effect.withParentSpan(program, parentSpan);
  };
  const stopBase = {
    runtimeAdapters,
    ...(credentialCipher === undefined ? {} : { credentialCipher }),
    targetOptions: drainTargetOptions,
    ...(launchMaterialStager === undefined ? {} : { launchMaterialStager }),
  };

  // A Boat launch that failed after its VM was created is stopped at once, by the same stop the
  // retained-launch sweep would make on its next tick: a paid VM does not wait a minute for a
  // decision that needs none. Every other runtime keeps the sweep's tick. The stops run in this
  // scope, made after Boat's, so they are interrupted before the Boat runtimes go.
  const retainedStops = yield* FiberSet.make();
  const runRetainedStop = yield* FiberSet.runtime(retainedStops)<WorkerServices>();
  const onLaunchRetained = (runId: string, adapter: RuntimeAdapterId): void => {
    if (adapter !== "boat") return;
    runRetainedStop(
      observedPass(
        "retained_launch_stop",
        stop(
          { ...stopBase, runId, stopReason: "failed" },
          {
            budgetMs: RETAINED_LAUNCH_DRAIN_BUDGET_MS,
            label: "retained launch",
          },
        ),
      ),
    );
  };
  // A stop that arrived while a launch had recorded no executor yet is made the moment the launch
  // records one, on every runtime: the person asked for it, and the executor was never theirs to
  // use. The same stop the lifecycle consumer makes, with its drain budget.
  const onLaunchStopRequested = (request: LaunchStopRequest): void => {
    runRetainedStop(
      observedPass(
        "launch_stop_request",
        stop(
          {
            ...stopBase,
            runId: request.runId,
            stopReason: request.stopReason,
            ...(request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId }),
          },
          {
            budgetMs: LIFECYCLE_STOP_DRAIN_BUDGET_MS,
            label: "stop requested during launch",
          },
        ),
      ),
    );
  };

  return {
    db,
    credentialCipher,
    runtimes,
    runtimeAdapters,
    registryClient,
    gitHubSourceIntegration,
    launchMaterialStager,
    targetOptions,
    drainTargetOptions,
    captureDrain,
    retained,
    boat,
    resourceReconciler,
    kubernetesAdapter: kubernetesAdapters[0],
    egressProxies: dockerAdapters.flatMap((adapter) =>
      adapter.egressProxies === undefined ? [] : [adapter.egressProxies],
    ),
    hostVm: hostVmAssembly,
    microvmImages:
      microvm === undefined ? undefined : { api: microvm.imageApi, namePrefix: microvm.namePrefix },
    onLaunchRetained,
    onLaunchStopRequested,
    stop,
  };
});

export const layerNoDeps: Layer.Layer<
  WorkspaceAssembly,
  WorkspaceAssemblyError,
  WorkerSettings | WorkerCredentialCipher | SealantDB | WorkerServices | BoatWorker | ResourceHost
> = Layer.effect(WorkspaceAssembly, makeAssembly);

/** The assembly over the worker's resource host, the one Boat provides too. */
export const layer: Layer.Layer<
  WorkspaceAssembly,
  WorkspaceAssemblyError,
  WorkerSettings | WorkerCredentialCipher | SealantDB | WorkerServices | BoatWorker
> = layerNoDeps.pipe(Layer.provide(ResourceHostModule.layer));

// ---------------------------------------------------------------------------------------------
// Job consumers
// ---------------------------------------------------------------------------------------------

type ConsumerRequirements = WorkspaceAssembly | WorkerSettings | WorkerServices | JobQueue;

/**
 * One consumer layer. Its handler runs on the root's services and observers, through the context
 * captured here (`Effect.runPromiseWith`), as one root fiber per delivery: pg-boss awaits it, and
 * the release below waits for it. Resolving completes the delivery; rejecting dead-letters it (no
 * retries). Failures are recorded on the domain rows by the handlers themselves.
 */
const consumerLayer = (
  queue: string,
  start: (
    assembly: WorkspaceAssemblyShape,
    env: WorkerEnv,
    run: <A, E>(effect: Effect.Effect<A, E, WorkerServices>) => Promise<A>,
  ) => Promise<JobQueueConsumer>,
): Layer.Layer<never, JobQueueConsumerStartError, ConsumerRequirements> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const assembly = yield* WorkspaceAssembly;
      const env = yield* WorkerSettings;
      const run = Effect.runPromiseWith(yield* Effect.context<WorkerServices>());
      yield* consumeScoped(queue, () => start(assembly, env, run));
    }),
  );

const BuildConsumer = consumerLayer("workspace-build", (assembly, env, run) =>
  consumeWorkspaceBuildJobs({
    databaseUrl: env.DATABASE_URL,
    concurrency: env.WORKSPACE_BUILD_QUEUE_PREFETCH,
    onMessage: ({ message, span }) =>
      run(
        processWorkspaceBuildJobEffect({
          ...buildOptions(assembly, env),
          jobId: message.jobId,
        }).pipe(
          Effect.tapCause((cause) =>
            Effect.logError("Workspace build job failed", cause).pipe(
              Effect.annotateLogs({ jobId: message.jobId }),
            ),
          ),
          Effect.withParentSpan(span),
          Effect.asVoid,
        ),
      ),
  }),
);

// Run-exec consumer: execute harness runs and deterministic check runs server-side (docker-exec +
// telemetry ingest), so the SDK can be a thin HTTP client. The API commits a run's dispatch with
// the run when it is created with a `command` (harness framing), via execWorkspace (`commands`,
// exec framing) or for dotfiles, then wakes a worker here; an older API's whole-command messages
// are drained too.
const RunExecConsumer = consumerLayer("run-exec", (assembly, env, run) =>
  consumeRunExecJobs({
    databaseUrl: env.DATABASE_URL,
    concurrency: env.RUN_EXEC_QUEUE_CONCURRENCY,
    onWakeUp: ({ message, span }) =>
      run(
        processRunExecDispatchEffect({
          runId: message.runId,
          workerId: env.WORKER_ID,
          ...(assembly.credentialCipher === undefined
            ? {}
            : { credentialCipher: assembly.credentialCipher }),
          targetOptions: assembly.targetOptions,
        }).pipe(
          Effect.tapCause((cause) =>
            Effect.logError("Run exec dispatch failed", cause).pipe(
              Effect.annotateLogs({ runId: message.runId }),
            ),
          ),
          Effect.withParentSpan(span),
        ),
      ),
    onMessage: ({ message, span }) =>
      run(
        processRunExecJobEffect({
          runId: message.runId,
          ...(message.command === undefined ? {} : { command: message.command }),
          ...(message.commands === undefined ? {} : { commands: message.commands }),
          ...(message.dotfiles === undefined ? {} : { dotfiles: message.dotfiles }),
          ...(message.user === undefined ? {} : { user: message.user }),
          ...(message.checkedExecutorRunId === undefined
            ? {}
            : { checkedExecutorRunId: message.checkedExecutorRunId }),
          ...(assembly.credentialCipher === undefined
            ? {}
            : { credentialCipher: assembly.credentialCipher }),
          targetOptions: assembly.targetOptions,
        }).pipe(
          Effect.tapCause((cause) =>
            Effect.logError("Run exec job failed", cause).pipe(
              Effect.annotateLogs({ runId: message.runId }),
            ),
          ),
          Effect.withParentSpan(span),
        ),
      ),
  }),
);

// Lifecycle consumer: execute workspace stop requests (user stop, restart's stop half) — remove the
// container via the runtime adapter and record the terminal "stopped" state. Runtime mutations stay
// in the worker so the API never needs a Docker socket.
const LifecycleConsumer = consumerLayer("workspace-lifecycle", (assembly, env, run) =>
  consumeWorkspaceLifecycleJobs({
    databaseUrl: env.DATABASE_URL,
    concurrency: env.WORKSPACE_BUILD_QUEUE_PREFETCH,
    onMessage: ({ message, span }) =>
      run(
        boundLifecycleStop(
          assembly.stop(
            {
              ...stopBaseOf(assembly),
              workspaceId: message.workspaceId,
              runId: message.runId,
              stopReason: message.stopReason,
            },
            {
              budgetMs: LIFECYCLE_STOP_DRAIN_BUDGET_MS,
              label: "lifecycle stop",
            },
            span,
          ),
        ).pipe(
          Effect.tap((outcome) =>
            Option.isSome(outcome) && outcome.value === "stopped"
              ? Effect.void
              : // The stop intent is durable (a stopped workspace is `stranded` to the reaper, a
                // replaced run `superseded`): the reaper finishes the drain and the stop.
                Effect.logWarning(
                  "Workspace stop deferred to the reaper: capture work not yet confirmed saved",
                ).pipe(
                  Effect.annotateLogs({
                    outcome: Option.getOrElse(outcome, () => "overran" as const),
                  }),
                ),
          ),
          Effect.tapCause((cause) => Effect.logError("Workspace stop failed", cause)),
          Effect.annotateLogs({
            workspaceId: message.workspaceId,
            runId: message.runId,
          }),
          Effect.asVoid,
        ),
      ),
  }),
);

// A link written or removed for a live Boat run is applied when the API says so, not at the run's
// next visit by the Boat sweep. The sweep is the fallback: a delivery that is lost, or that finds
// the run not ready to configure, is completed and nothing is retried.
const BoatLinkConsumer: Layer.Layer<never, JobQueueConsumerStartError, ConsumerRequirements> =
  Layer.unwrap(
    Effect.map(WorkspaceAssembly, (assembly) => {
      const applyLink = assembly.boat?.applyLink;
      return applyLink === undefined
        ? Layer.empty
        : consumerLayer("boat-resource-link", (_assembly, env, run) =>
            consumeBoatResourceLinkJobs({
              databaseUrl: env.DATABASE_URL,
              concurrency: BOAT_RESOURCE_PASS.linkJobs,
              onMessage: ({ message }) =>
                run(
                  fromPromise("boat_resource_link", () => applyLink(message.runId)).pipe(
                    Effect.tap((outcome) =>
                      outcome === "configured"
                        ? Effect.void
                        : Effect.logInfo("Boat resource link left to the sweep").pipe(
                            Effect.annotateLogs({ outcome }),
                          ),
                    ),
                    Effect.tapError((error) =>
                      Effect.logError(
                        "Boat resource link job failed; the sweep applies the link",
                        error.cause,
                      ),
                    ),
                    Effect.annotateLogs({
                      workspaceId: message.workspaceId,
                      runId: message.runId,
                    }),
                    Effect.asVoid,
                  ),
                ),
            }),
          );
    }),
  );

/**
 * Every consumer, each in a layer of its own: `mergeAll` releases siblings in parallel, so on
 * shutdown every consumer stops fetching at once and each waits for its delivery in hand. One after
 * another, the later ones would keep taking deliveries while the first drained.
 */
export const ConsumersLayer: Layer.Layer<never, JobQueueConsumerStartError, ConsumerRequirements> =
  Layer.mergeAll(BuildConsumer, RunExecConsumer, LifecycleConsumer, BoatLinkConsumer);

const stopBaseOf = (assembly: WorkspaceAssemblyShape) => ({
  runtimeAdapters: assembly.runtimeAdapters,
  ...(assembly.credentialCipher === undefined
    ? {}
    : { credentialCipher: assembly.credentialCipher }),
  targetOptions: assembly.drainTargetOptions,
  ...(assembly.launchMaterialStager === undefined
    ? {}
    : { launchMaterialStager: assembly.launchMaterialStager }),
});

/** The build pipeline's options, shared by the consumer and the reaper that re-drives it. */
const buildOptions = (assembly: WorkspaceAssemblyShape, env: WorkerEnv) => ({
  workerId: env.WORKER_ID,
  leaseDurationMs: env.WORKSPACE_BUILD_JOB_LEASE_DURATION_MS,
  imageBuildMaxMs: env.WORKSPACE_IMAGE_BUILD_MAX_MS,
  launchLeaseMs: env.WORKSPACE_LAUNCH_LEASE_MS,
  preservationLeadMs: env.WORKSPACE_CAPTURE_DEADLINE_LEAD_MS,
  runtimes: assembly.runtimes,
  defaultRuntimeAdapterId: env.DEFAULT_RUNTIME_ADAPTER,
  gitHubSourceIntegration: assembly.gitHubSourceIntegration,
  registryClient: assembly.registryClient,
  ...(assembly.credentialCipher === undefined
    ? {}
    : { credentialCipher: assembly.credentialCipher }),
  ...(assembly.launchMaterialStager === undefined
    ? {}
    : { launchMaterialStager: assembly.launchMaterialStager }),
  onLaunchRetained: assembly.onLaunchRetained,
  onLaunchStopRequested: assembly.onLaunchStopRequested,
});

// ---------------------------------------------------------------------------------------------
// Sweeps
// ---------------------------------------------------------------------------------------------

type SweepRequirements = WorkspaceAssembly | WorkerSettings | WorkerServices;

const sweepsLayer = <E>(
  build: (
    assembly: WorkspaceAssemblyShape,
    env: WorkerEnv,
  ) => Effect.Effect<void, E, SweepRequirements | Scope.Scope>,
): Layer.Layer<never, E, SweepRequirements> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* build(yield* WorkspaceAssembly, yield* WorkerSettings);
    }),
  );

/** The sweeps every workspace worker runs, whatever its runtimes. */
const RuntimeSweeps = sweepsLayer((assembly, env) =>
  Effect.gen(function* () {
    const drain = assembly.captureDrain;
    const lifecycle = {
      runtimeAdapters: assembly.runtimeAdapters,
      targetOptions: assembly.drainTargetOptions,
      captureDrain: drain,
      ...(assembly.launchMaterialStager === undefined
        ? {}
        : { launchMaterialStager: assembly.launchMaterialStager }),
    };
    const cipher =
      assembly.credentialCipher === undefined
        ? {}
        : { credentialCipher: assembly.credentialCipher };

    // The reaper re-drives the same pipeline as the consumer, so it takes the same registered
    // runtimes: a reaped job builds with the same builder a first delivery would.
    yield* sweep(
      "build_job_reaper",
      {
        every: env.WORKSPACE_BUILD_JOB_REAPER_INTERVAL_MS,
        firstAfter: env.WORKSPACE_BUILD_JOB_REAPER_INTERVAL_MS,
      },
      // A recoverable job goes back to the build queue, so the build consumers (at most their
      // prefetch at once) run it, never the reaper beside them.
      reapStaleWorkspaceBuildJobsEffect({
        ...buildOptions(assembly, env),
        redrive: (jobId) =>
          fromPromise("build_job_redrive", () =>
            publishWorkspaceBuildJobRequested(env.DATABASE_URL, {
              kind: workspaceBuildJobRequestedMessageKind,
              jobId,
            }),
          ),
      }),
    );

    // Stranded runs: a run whose worker was lost is failed (never started again), and a dispatch
    // whose wake-up was lost is woken again. Its first pass at start, so a restarted worker
    // settles what its last life left at once.
    yield* sweep(
      "stranded_run_reaper",
      { every: STRANDED_RUN_REAPER_INTERVAL },
      reapStrandedRunsEffect({
        wake: (runId, trace) =>
          fromPromise("stranded_run_wake", () =>
            publishRunExecWakeUp(env.DATABASE_URL, runId, trace),
          ),
      }).pipe(
        Effect.tap((report) =>
          report.workerLost + report.woken + report.neverClaimed > 0
            ? Effect.logInfo("Stranded-run reaper").pipe(Effect.annotateLogs({ ...report }))
            : Effect.void,
        ),
      ),
    );

    // Expiry reaper: stop live runtimes whose workspace TTL elapsed (and stranded containers whose
    // stop was lost), so a self-host install doesn't accumulate dead containers. On Kubernetes,
    // objects that outlived their runtime instance row go too, through the one preservation
    // policy: a capture Pod goes only with evidence it may.
    const kubernetesAdapter = assembly.kubernetesAdapter;
    yield* sweep(
      "expiry_reaper",
      {
        every: env.WORKSPACE_EXPIRY_REAPER_INTERVAL_MS,
        firstAfter: env.WORKSPACE_EXPIRY_REAPER_INTERVAL_MS,
      },
      Effect.all(
        [
          kubernetesAdapter === undefined
            ? Effect.void
            : observedPass(
                "kubernetes_orphan_reaper",
                reapOrphanedKubernetesResourcesEffect({
                  adapter: kubernetesAdapter,
                  ledger: drain.ledger,
                }),
              ),
          observedPass(
            "workspace_expiry",
            reapExpiredWorkspacesEffect({
              ...cipher,
              runtimeAdapters: assembly.runtimeAdapters,
              targetOptions: assembly.drainTargetOptions,
              captureDrain: drain,
            }),
          ),
        ],
        { concurrency: "unbounded", discard: true },
      ),
    );

    // Deadline preservation: a runtime with its own lifetime (a MicroVM's maximum duration) gets
    // its final drain and a planned stop early enough to finish before the platform ends it.
    yield* sweep(
      "deadline_preservation",
      {
        every: env.WORKSPACE_CAPTURE_DEADLINE_SWEEP_INTERVAL_MS,
        firstAfter: env.WORKSPACE_CAPTURE_DEADLINE_SWEEP_INTERVAL_MS,
      },
      preserveBeforeDeadlineEffect({
        ...lifecycle,
        ...cipher,
        deadline: {
          leadMs: env.WORKSPACE_CAPTURE_DEADLINE_LEAD_MS,
          watchWindowMs: env.WORKSPACE_CAPTURE_DEADLINE_WATCH_MS,
        },
      }),
    );

    // Exit reconciler: a runtime that dies on its own (`docker kill`, OOM, node loss) is recorded
    // `failed` with its exit code instead of staying `ready` until a client probes it. Docker
    // (`docker events`) and Kubernetes (a Pod watch) push exits as they happen; the poll is the
    // convergence net behind those streams. The first pass runs at boot so a restart catches up.
    yield* sweep(
      "exit_reconciler",
      { every: env.WORKSPACE_RUNTIME_EXIT_POLL_INTERVAL_MS },
      reconcileRuntimeExitsEffect(lifecycle),
    );
    // The pushed exits, each checked on this graph's services and observers.
    yield* watchRuntimeExitsEffect(lifecycle);
  }),
);

/**
 * Recovery of retained executors: a capture executor kept because its disk holds work not
 * confirmed saved is restarted on its own disk where the runtime can (Docker), drained with a FINAL
 * flush and only then removed; elsewhere it is reported and kept. A pass runs as soon as an
 * executor is recorded retained, and every WORKSPACE_RECOVERY_SWEEP_INTERVAL_MS for attempts that
 * fall due. Passes may overlap, up to {@link MAX_OVERLAPPING_RECOVERY_SWEEPS} (review 9 #8): each
 * executor's attempt holds its own recovery claim, so a pass busy with one slow attempt never keeps
 * another executor's first attempt waiting. At most one pass waits for a slot; asks that arrive
 * meanwhile are folded into it.
 */
const RecoverySweep = sweepsLayer((assembly, env) =>
  Effect.gen(function* () {
    const slots = yield* Semaphore.make(MAX_OVERLAPPING_RECOVERY_SWEEPS);
    const passes = yield* FiberSet.make();
    // Executors recorded retained since the last pass began: the next pass takes exactly them.
    const justRetained = new Set<string>();
    let waiting = false;
    const pass = Effect.suspend(() => {
      waiting = false;
      const runIds = justRetained.size === 0 ? undefined : [...justRetained];
      justRetained.clear();
      return recoverRetainedExecutorsEffect({
        runtimeAdapters: assembly.runtimeAdapters,
        targetOptions: assembly.drainTargetOptions,
        // A restarted executor boots again: its capture token is unsealed and staged where it was
        // created to read it.
        ...(assembly.credentialCipher === undefined
          ? {}
          : { credentialCipher: assembly.credentialCipher }),
        ...(assembly.launchMaterialStager === undefined
          ? {}
          : { launchMaterialStager: assembly.launchMaterialStager }),
        captureDrain: assembly.captureDrain,
        ...(runIds === undefined ? {} : { runIds }),
      });
    });
    const ask = Effect.suspend(() => {
      if (waiting) return Effect.void;
      waiting = true;
      return FiberSet.run(passes, Semaphore.withPermits(slots, 1)(observedPass("recovery", pass)));
    }).pipe(Effect.asVoid);

    yield* Queue.take(assembly.retained).pipe(
      Effect.tap((runId) => Effect.sync(() => justRetained.add(runId))),
      Effect.andThen(ask),
      Effect.forever,
      // Ends only on a defect, which leaves retained launches to the tick below: said, not silent.
      logFailure("Workspace recovery stopped taking retained launches"),
      Effect.forkScoped,
    );
    yield* sweep(
      "recovery_tick",
      {
        every: env.WORKSPACE_RECOVERY_SWEEP_INTERVAL_MS,
        firstAfter: env.WORKSPACE_RECOVERY_SWEEP_INTERVAL_MS,
      },
      ask,
    );
  }),
);

/** Stores, retention and credentials: what keeps the install's rows and disks in bounds. */
const RetentionSweeps = sweepsLayer((assembly, env) =>
  Effect.gen(function* () {
    // Image retention: images no live workspace launched from and no retained plan needs are
    // deleted from the store; build scratch that outlived its build is swept from the OS temp dir.
    // The first pass runs shortly after boot so an upgrade reclaims a full disk without waiting.
    if (env.WORKSPACE_IMAGE_GC_ENABLED) {
      const hostVm = assembly.hostVm;
      yield* sweep(
        "image_retention",
        {
          every: env.WORKSPACE_IMAGE_GC_INTERVAL_MS,
          firstAfter: IMAGE_RETENTION_BOOT_DELAY,
        },
        Effect.gen(function* () {
          const contexts = yield* fromPromise("stale_build_contexts", () =>
            sweepStaleBuildContexts({
              olderThanMs: STALE_BUILD_CONTEXT_AGE_MS,
            }),
          );
          const images = yield* reapWorkspaceImagesEffect({
            registryClient: assembly.registryClient,
            retainedPlans: env.WORKSPACE_IMAGE_RETAINED_PLANS,
            minAgeMs: env.WORKSPACE_IMAGE_MIN_AGE_HOURS * 60 * 60 * 1000,
            // MicroVM images are in no registry: retention deletes them with the image API.
            ...(assembly.microvmImages === undefined
              ? {}
              : { microvmImages: assembly.microvmImages }),
          });
          if (contexts.removed > 0 || images.deleted > 0 || images.failed > 0) {
            yield* Effect.logInfo("Workspace image retention").pipe(
              Effect.annotateLogs({
                ...images,
                staleBuildContextsRemoved: contexts.removed,
                staleBuildContextBytes: contexts.reclaimedBytes,
              }),
            );
          }
          // Host VM base disks: kept while a runner, an unremoved run or a kept data disk needs one.
          if (hostVm !== undefined) {
            const baseDisks = yield* reapHostVmBaseImagesEffect(hostVm);
            if (baseDisks.deleted > 0 || baseDisks.failed > 0) {
              yield* Effect.logInfo("Host VM base disk retention").pipe(
                Effect.annotateLogs({ ...baseDisks }),
              );
            }
          }
        }),
      );
    }

    // Run-record retention, only when the operator set SEALANT_RUN_RECORD_RETENTION_DAYS: the
    // records of runs that finished longer ago are deleted, in bounded chunks of rows.
    const days = env.SEALANT_RUN_RECORD_RETENTION_DAYS;
    if (days !== undefined) {
      yield* sweep(
        "run_record_retention",
        {
          every: RECORD_RETENTION_INTERVAL,
          firstAfter: RECORD_RETENTION_BOOT_DELAY,
        },
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const finishedBefore = new Date(now - days * 24 * 60 * 60 * 1000);
          const deleted = yield* deleteExpiredRunRecords(assembly.db, {
            finishedBefore,
          });
          if (deleted.rows > 0) {
            yield* Effect.logInfo("Run record retention").pipe(
              Effect.annotateLogs({
                ...deleted,
                retentionDays: days,
                finishedBefore,
              }),
            );
          }
        }),
      );
    }

    // Run-exec job rows hold a command's arguments. The worker deletes each when it takes it; this
    // sweep removes what a failed delete or an older worker left (finished, dead-lettered, or
    // `active` for over ten minutes).
    yield* sweep(
      "run_exec_job_rows",
      {
        every: RUN_EXEC_JOB_SWEEP_INTERVAL,
        firstAfter: RUN_EXEC_JOB_SWEEP_BOOT_DELAY,
      },
      fromPromise("run_exec_job_rows", () => sweepRunExecJobRows(env.DATABASE_URL)).pipe(
        Effect.tap((deleted) =>
          deleted > 0
            ? Effect.logInfo("Run-exec job sweep").pipe(Effect.annotateLogs({ deleted }))
            : Effect.void,
        ),
      ),
    );

    // Credential placements are pushed again with a backoff per placement, carried across passes.
    const placementBackoff: PlacementSweepBackoff = new Map();
    yield* sweep(
      "credential_placements",
      { every: PLACEMENT_SWEEP_INTERVAL },
      sweepCredentialPlacements({
        targetOptions: assembly.targetOptions,
        backoff: placementBackoff,
      }),
    );

    // Resource instances: restart what ended on its own, stop what nobody reached for its idle
    // time, converge every reach network. The first pass at start.
    const reconciler = assembly.resourceReconciler;
    if (reconciler !== undefined) {
      yield* sweep(
        "resource_instances",
        { every: env.SEALANT_RESOURCE_TICK_MS },
        fromPromise("resource_instances", () => reconciler.tick()).pipe(
          Effect.tap((report) =>
            report.restarted.length + report.stopped.length + report.idleStopped.length > 0 ||
            report.problems.length > 0
              ? Effect.logInfo("Resource instances reconciled").pipe(
                  Effect.annotateLogs({ report }),
                )
              : Effect.void,
          ),
        ),
      );
    }
  }),
);

/**
 * Keep-fresh sweepers, each the only refresher of its provider's login: claude SESSION credentials
 * only stay fresh when the official CLI runs against them, and workspaces and inference hold copies
 * of Codex and Antigravity logins that cannot refresh. They need the credential cipher; without
 * SEALANT_CREDENTIALS_KEY there is nothing to refresh.
 */
const CredentialRefreshSweeps = sweepsLayer((assembly) =>
  Effect.gen(function* () {
    const credentialCipher = assembly.credentialCipher;
    if (credentialCipher === undefined) return;
    const options = { credentialCipher, targetOptions: assembly.targetOptions };
    yield* sweep(
      "claude_session_refresh",
      {
        every: CLAUDE_SESSION_REFRESH_INTERVAL_MS,
        firstAfter: CLAUDE_SESSION_REFRESH_INTERVAL_MS,
      },
      refreshClaudeSessionCredentials(options),
    );
    yield* sweep(
      "codex_session_refresh",
      {
        every: CODEX_SESSION_REFRESH_INTERVAL_MS,
        firstAfter: CODEX_SESSION_REFRESH_INTERVAL_MS,
      },
      refreshCodexSessionCredentials(options),
    );
    yield* sweep(
      "antigravity_session_refresh",
      {
        every: ANTIGRAVITY_SESSION_REFRESH_INTERVAL_MS,
        firstAfter: ANTIGRAVITY_SESSION_REFRESH_INTERVAL_MS,
      },
      refreshAntigravitySessionCredentials(options),
    );
  }),
);

/**
 * Egress proxies (workspace isolation §7.3): every live proxy's lease is renewed with the stored
 * revocation watermark, a proxy behind storage is pushed again, and one that stops answering is
 * killed and started again with the same CA and the full stored policy. Its first pass runs at
 * boot, so a worker restart reconnects within one pass, well inside the proxies' 120 s lease.
 */
const EgressProxySweep = sweepsLayer((assembly) =>
  Effect.gen(function* () {
    if (assembly.egressProxies.length === 0) return;
    const cipher = assembly.credentialCipher;
    if (cipher === undefined) {
      yield* Effect.logWarning(
        "Egress proxies are configured but SEALANT_CREDENTIALS_KEY is not: proxy-backed workspaces cannot launch, and no proxy lease is renewed.",
      );
      return;
    }
    const repo = yield* WorkspaceEgressRepo;
    yield* sweep(
      "egress_proxies",
      { every: EGRESS_PROXY_HEARTBEAT_MS },
      Effect.forEach(
        assembly.egressProxies,
        (proxies) =>
          sweepEgressProxies({ repo, cipher, proxies }).pipe(
            Effect.tap((counts) =>
              counts.pushed + counts.restarted + counts.failed > 0
                ? Effect.logInfo("Egress proxy sweep").pipe(Effect.annotateLogs({ ...counts }))
                : Effect.void,
            ),
          ),
        // One orchestrator per Docker adapter, of which a worker has at most one.
        { concurrency: "unbounded", discard: true },
      ),
    );
  }),
);

/** Boat's sweeps, for a worker that runs Boat at all. */
const BoatSweeps = sweepsLayer((assembly, env) =>
  Effect.gen(function* () {
    const boat = assembly.boat;
    if (boat === undefined) return;
    const services = yield* Effect.context<WorkerServices>();
    const runWith = Effect.runPromiseWith(services);

    // What this worker does for Boat, written at start (before the first consumer takes a job,
    // since this layer is built beside them) and every minute after: the API answers "can this
    // install launch Boat" from it, so a create no worker can serve is refused at create.
    const reportLaunch = fromPromise("boat_launch_report", () => boat.reportLaunch(env.WORKER_ID));
    yield* observedPass("boat_launch_report", reportLaunch);
    // Again once the start-time pass has pinned the install's own key, which it runs without
    // holding the start up: until then this worker reports it cannot launch in that account.
    yield* fromPromise("boat_startup", () => boat.startup).pipe(
      Effect.andThen(reportLaunch),
      (self) => observedPass("boat_launch_report", self),
      Effect.forkScoped,
    );
    yield* sweep(
      "boat_launch_report",
      {
        every: BOAT_LAUNCH_REPORT_INTERVAL,
        firstAfter: BOAT_LAUNCH_REPORT_INTERVAL,
      },
      reportLaunch,
    );

    // A run held as it is stays in the sweeps' pages and is visited on every pass: each line lists
    // it when it is first held, then once an hour.
    const allocationHeldDue = boatKeptReports();
    const convergenceHeldDue = boatKeptReports();
    // The nudge: Boat's convergence sweep calls the shared stop for a Boat run that is stopping or
    // failed, as the expiry reaper calls it for every runtime. The stop decides; the sweep asks.
    const stopBoatRun: BoatSharedStop = ({ runId, stopReason }) =>
      runWith(
        assembly.stop(
          { ...stopBaseOf(assembly), runId, stopReason },
          {
            budgetMs: RETAINED_LAUNCH_DRAIN_BUDGET_MS,
            label: "Boat convergence",
          },
        ),
      );
    /**
     * One pass of Boat's sweeps for one account, each sweep from where it stopped last for that
     * account: its creates, its stops and cleanups, its resource links, its build journals.
     */
    const sweepAccount = (stack: BoatWorkerStack) =>
      Effect.gen(function* () {
        const { cursors } = stack;
        const report = yield* fromPromise("boat_allocations", () =>
          stack.reconcileAllocations({
            limit: 20,
            ...(cursors.vm === undefined ? {} : { after: cursors.vm }),
          }),
        );
        cursors.vm = report.next;
        const now = yield* Clock.currentTimeMillis;
        const reconcileConvergence = stack.reconcileConvergence;
        if (reconcileConvergence !== undefined) {
          const converged = yield* fromPromise("boat_convergence", () =>
            reconcileConvergence({
              limit: 20,
              ...(cursors.convergence === undefined ? {} : { after: cursors.convergence }),
              stop: stopBoatRun,
            }),
          );
          cursors.convergence = converged.next;
          // A stop still draining or busy is at work, and a kept VM is reported by the sweep
          // itself, once an hour: only what nothing is settling is listed every pass.
          const held = boatConvergenceObligations(converged.entries, (runId) =>
            convergenceHeldDue(runId, now),
          );
          if (held.length > 0)
            yield* Effect.logWarning("Boat stop obligations remain").pipe(
              Effect.annotateLogs({ entries: held }),
            );
        }
        const reconcileResources = stack.reconcileResources;
        if (reconcileResources !== undefined) {
          const resources = yield* fromPromise("boat_resources", () =>
            reconcileResources({
              limit: 20,
              ...(cursors.resource === undefined ? {} : { after: cursors.resource }),
              live: {
                limit: BOAT_RESOURCE_PASS.livePage,
                ...(cursors.liveResource === undefined ? {} : { after: cursors.liveResource }),
              },
            }),
          );
          cursors.resource = resources.next;
          cursors.liveResource = resources.live?.next;
          // A live run both pages reached is listed once: the second reports the first's outcome.
          const paged = new Set(resources.entries.map((entry) => entry.runId));
          const held = boatResourceObligations([
            ...(resources.live?.entries ?? []).filter((entry) => !paged.has(entry.runId)),
            ...resources.entries,
          ]);
          if (held.length > 0)
            yield* Effect.logWarning("Boat resource obligations remain").pipe(
              Effect.annotateLogs({ entries: held }),
            );
        }
        const reconcileCatalog = stack.reconcileCatalog;
        if (reconcileCatalog !== undefined)
          yield* fromPromise("boat_catalog", () => reconcileCatalog());
        // A launch still being created is not an obligation, and a run held as it is is listed
        // once an hour: a failed read and a launch with more than one VM are listed every pass.
        const unresolved = boatAllocationObligations(report.entries, (runId) =>
          allocationHeldDue(runId, now),
        );
        if (unresolved.length > 0)
          yield* Effect.logWarning("Boat allocation obligations remain").pipe(
            Effect.annotateLogs({ entries: unresolved }),
          );
      }).pipe(Effect.annotateLogs({ account: stack.accountId ?? "default" }));

    /** Every Boat account that has runs, the default one first; one failing stops no other. */
    yield* sweep(
      "boat_reconcile",
      { every: BOAT_SWEEP_INTERVAL },
      Effect.gen(function* () {
        // Accounts sealant has not pinned are pinned first, and their old things looked for: until
        // pinned, such an account takes no new workspace.
        const resolved = yield* fromPromise("boat_wallets", () => boat.resolveWallets());
        const pinned = resolved
          .filter((each) => each.outcome === "pinned")
          .map((each) => each.accountId);
        if (pinned.length > 0) {
          yield* Effect.logInfo("Boat accounts pinned to the wallet their things are in").pipe(
            Effect.annotateLogs({ accounts: pinned }),
          );
          yield* observedPass(
            "boat_key_reports",
            fromPromise("boat_key_reports", () => boat.refreshKeyReports({ force: pinned })),
          );
          if (pinned.includes("default")) yield* observedPass("boat_launch_report", reportLaunch);
        }
        const stacks = yield* fromPromise("boat_stacks", () => boat.sweptStacks());
        for (const stack of stacks) yield* observedPass("boat_account", sweepAccount(stack));
        // What an interrupted full check of a Boat key left in Boat is deleted here, once its claim
        // has passed.
        const proofs = yield* fromPromise("boat_key_proofs", () => boat.sweepKeyProofs());
        const pending = proofs.filter((each) => each.outcome === "pending");
        if (pending.length > 0)
          yield* Effect.logWarning(
            "Boat full checks still hold something in Boat; the next pass tries again",
          ).pipe(
            Effect.annotateLogs({
              proofs: pending.map((each) => each.proofId),
            }),
          );
        // Saved images an account made in a wallet it no longer names: removed there.
        const removeImagesElsewhere = boat.removeImagesElsewhere;
        if (removeImagesElsewhere !== undefined) {
          const elsewhere = yield* fromPromise("boat_images_elsewhere", () =>
            removeImagesElsewhere(),
          );
          for (const each of elsewhere)
            if (each.removed > 0)
              yield* Effect.logInfo(
                "Boat images removed from a wallet their account no longer names",
              ).pipe(Effect.annotateLogs({ ...each }));
        }
        const reconcileRemovals = boat.reconcileRemovals;
        if (reconcileRemovals !== undefined) {
          const removals = yield* fromPromise("boat_removals", () => reconcileRemovals());
          for (const removal of removals)
            if (removal.outcome === "removed")
              yield* Effect.logInfo("Boat account removed; its saved images are deleted").pipe(
                Effect.annotateLogs({ account: removal.accountId }),
              );
        }
      }),
    );

    // A restart dropped every tunnel carrier this worker held. The sweep above reopens a run's only
    // when it configures it: twenty live runs a pass, each after a full configuration. Reopen every
    // live run's carrier now, beside the sweep: a carrier the sweep opens first is left as it is.
    const reopenCarriers = boat.reopenCarriers;
    if (reopenCarriers !== undefined) {
      yield* fromPromise("boat_carriers", () => reopenCarriers()).pipe(
        Effect.tap(({ runIds }) =>
          runIds.length > 0
            ? Effect.logInfo("Boat tunnel carriers reopened").pipe(
                Effect.annotateLogs({ runs: runIds.length }),
              )
            : Effect.void,
        ),
        (self) => observedPass("boat_carriers", self),
        Effect.forkScoped,
      );
    }
    // A session whose sealed bearer no longer opens cannot be drained: said at start, by run. It
    // reads the database only and never stops the worker.
    const verifyBearers = boat.verifyBearers;
    if (verifyBearers !== undefined) {
      yield* fromPromise("boat_bearers", () => verifyBearers()).pipe(
        Effect.tap(({ checked, unopened }) =>
          unopened.length > 0
            ? Effect.logError(
                "Boat sealed bearers do not open; their sessions cannot be drained",
              ).pipe(Effect.annotateLogs({ runs: unopened, checked }))
            : checked > 0
              ? Effect.logInfo("Boat sealed bearers open").pipe(
                  Effect.annotateLogs({ runs: checked }),
                )
              : Effect.void,
        ),
        (self) => observedPass("boat_bearers", self),
        Effect.forkScoped,
      );
    }

    // Every Boat key's report kept fresh: the install's own key checked now, at start, and every
    // key whose report is a day old checked again (looked at hourly). Read-only calls to Boat.
    const refreshKeys = (force: readonly string[]) =>
      fromPromise("boat_key_reports", () => boat.refreshKeyReports({ force })).pipe(
        Effect.tap((outcomes) => {
          const unanswered = outcomes.filter(
            (each) => each.outcome !== "refreshed" && each.outcome !== "fresh",
          );
          return unanswered.length > 0
            ? Effect.logWarning("Boat key reports not refreshed; the last ones are kept").pipe(
                Effect.annotateLogs({ accounts: unanswered }),
              )
            : Effect.void;
        }),
      );
    yield* observedPass("boat_key_reports", refreshKeys(["default"])).pipe(
      Effect.andThen(
        observedPass("boat_key_reports", refreshKeys([])).pipe(
          Effect.repeat({
            schedule: Schedule.spaced(BOAT_KEY_REFRESH_INTERVAL),
          }),
          Effect.delay(BOAT_KEY_REFRESH_INTERVAL),
        ),
      ),
      Effect.forkScoped,
    );

    // Boat image retention: each Boat account's saved images that no workspace can use any more
    // are removed (`reapImages`), hourly by default, the first pass a minute after start.
    const reapImages = boat.reapImages;
    if (reapImages !== undefined && env.SEALANT_BOAT_IMAGE_GC_ENABLED) {
      yield* sweep(
        "boat_image_retention",
        {
          every: env.SEALANT_BOAT_IMAGE_GC_INTERVAL_MS,
          firstAfter: BOAT_IMAGE_RETENTION_BOOT_DELAY,
        },
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const accounts = yield* fromPromise("boat_image_retention", () =>
            reapImages({
              stoppedSince: new Date(now - env.SEALANT_BOAT_IMAGE_RESUME_DAYS * 86_400_000),
              unusedSince: new Date(now - env.SEALANT_BOAT_IMAGE_MIN_AGE_HOURS * 3_600_000),
            }),
          );
          for (const account of accounts) {
            if (account.removed > 0)
              yield* Effect.logInfo("Boat images no workspace can use were removed").pipe(
                Effect.annotateLogs({
                  account: account.accountId,
                  removed: account.removed,
                  kept: account.kept,
                }),
              );
            if (account.obligations.length > 0)
              yield* Effect.logWarning(
                "Boat image removals remain; the next pass tries again",
              ).pipe(
                Effect.annotateLogs({
                  account: account.accountId,
                  entries: account.obligations,
                }),
              );
          }
        }),
      );
    }
  }),
);

/**
 * Every sweep, each group in its own layer: on shutdown they are interrupted together (beside the
 * consumers' drain), before the assembly they run on is released.
 */
export const SweepsLayer: Layer.Layer<never, never, SweepRequirements> = Layer.mergeAll(
  RuntimeSweeps,
  RecoverySweep,
  RetentionSweeps,
  CredentialRefreshSweeps,
  EgressProxySweep,
  BoatSweeps,
);
