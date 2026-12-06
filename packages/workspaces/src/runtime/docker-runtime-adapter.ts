import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import {
  EXECUTOR_CAPTURE_SOCKET,
  EXECUTOR_CONTROL_MOUNT,
} from "@sealant/api-contracts/control-scope";
import { needsEgressProxy } from "@sealant/api-contracts/network-policy";
import { wantsExecutorSockets } from "@sealant/validators";
import { Effect, Fiber, Result, Schema, type Scope } from "effect";

import { childProcessEnv } from "../child-process-env.js";
import { getHarnessIntegration } from "../harness/integrations.js";
import {
  CAPTURE_HARNESS_HOME_ENV,
  CAPTURE_SOURCE_ONLY_ENV,
  captureOwnerMapEnv,
  captureSourceEnv,
} from "./capture-source.js";
import { formatCidr, type Cidr } from "./cidr.js";
import { buildCredentialFileWriteScript } from "./credential-files.js";
import {
  type DaemonSentryConfig,
  daemonTelemetryEnv,
  withLaunchTelemetry,
} from "./daemon-telemetry.js";
import {
  EGRESS_PROXY_BACKED_LABEL,
  egressProxyGateArgs,
  proxiedWorkspaceArgs,
} from "./docker-egress-proxy.js";
import {
  attachedNetworks,
  ENDPOINT_SYSCTLS_MIN_ENGINE,
  imageCommand,
  metadataDnsServer,
  mirrorConnectArgv,
  namespaceDnsServers,
  NETWORK_GATE_MARKER,
  networkGateArgs,
  prohibitRouteScript,
  prohibitedEgress,
  publicHostAddresses,
  reversePathFilterOffArgs,
  workspaceEgressNetworkCreateArgv,
  workspaceEgressNetworkName,
  type DockerEgressPolicy,
  type WorkspaceMirrorContainer,
} from "./docker-egress.js";
import { engineAtLeast, probeIsolatedGatewaySupport } from "./docker-isolated-network.js";
import {
  dockerMemoryArgs,
  dockerMemoryPolicyNeedsHost,
  parseDockerHostMemory,
  resolveDockerMemoryLimits,
  type DockerMemoryLimits,
  type DockerMemoryPolicy,
} from "./docker-memory-limits.js";
import { dockerdRegistryMirrorArgs, registryMirrorHostNames } from "./docker-registry-mirrors.js";
import {
  assertDockerVolumeConfiguration,
  assertDockerVolumeSourceDirectories,
  dockerVolumeMountArgs,
  prepareDockerControlDirectory,
  resolveDockerVolumeMount,
  resolveDockerVolumeMounts,
  type DockerVolumeMapping,
  type ResolvedDockerVolumeMount,
} from "./docker-volume-mounts.js";
import { EgressProxyOrchestrator, isolatedNetworkName } from "./egress-proxy-orchestrator.js";
import {
  completeReadyLaunch,
  failLaunch,
  launchHoldsCaptures,
  reportStartedLaunch,
  type RuntimeAdapterLaunchHooks,
  type RuntimeLaunchIdentity,
} from "./launch-retention.js";
import {
  bindRootMountPath,
  bindableMountsEnv,
  bindsEnv,
  collectMountIntents,
  dockerBindArgsForIntent,
  STANDBY_ROOT_MOUNT_PATH,
  type RuntimeMountIntent,
} from "./mount-intent.js";
import {
  nothingToSaveDetail,
  SEALANTD_EXIT_NOTHING_TO_SAVE,
  parseRuntimeAdapterLaunchInput,
  removalRefused,
  parseRuntimeAdapterLaunchResult,
  parseRuntimeAdapterStopInput,
  parseRuntimeAdapterStopResult,
  parseRuntimeAdapterSupportInput,
  parseRuntimeAdapterSupport,
  type CredentialFileInjection,
  type WorkspaceCloneAuth,
  type RuntimeAdapterSupportInput,
  type RuntimeAdapter,
  scopedExitWatch,
  type RuntimeAdapterExitWatch,
  type RuntimeAdapterExitWatchInput,
  type RuntimeAdapterInspectInput,
  type RuntimeAdapterInspectResult,
  type RuntimeAdapterLaunchInput,
  type RuntimeAdapterLaunchResult,
  type RuntimeAdapterRecoverInput,
  type RuntimeAdapterParkInput,
  type RuntimeAdapterParkResult,
  type RuntimeAdapterRecoverResult,
  type RuntimeAdapterStopInput,
  type RuntimeAdapterStopResult,
  type RuntimeAdapterSupport,
} from "./runtime-adapter.js";
import {
  adapterFail,
  adapterSync,
  adapterTry,
  type RuntimeAdapterError,
  runtimeAdapterError,
} from "./runtime-call.js";

const execFileAsync = promisify(execFile);

/**
 * The signal of the lifecycle call (`stop`, `inspect`, `recover`, `parkRetained`, `locate`) that a
 * `docker` command runs for: every command the call starts, in whichever helper, is killed once
 * its calling fiber is interrupted (`dockerCall`). A launch runs under none: its failure path must
 * still remove what it made after its caller has gone.
 */
const callSignal = new AsyncLocalStorage<AbortSignal>();

/** `run`, its commands killed when the current call's signal aborts as well as their own. */
const underCallSignal =
  (run: DockerCommandRunner): DockerCommandRunner =>
  (command, args, options) => {
    const call = callSignal.getStore();
    if (call === undefined)
      return options === undefined ? run(command, args) : run(command, args, options);
    const signal = options?.signal === undefined ? call : AbortSignal.any([call, options.signal]);
    return run(command, args, { ...options, signal });
  };

/** `work`, with every `docker` command it starts under `signal`. */
const withCallSignal = async <A>(
  signal: AbortSignal | undefined,
  work: () => Promise<A>,
): Promise<A> => {
  if (signal === undefined) return work();
  signal.throwIfAborted();
  return callSignal.run(signal, work);
};

/** A lifecycle call's `docker` work, every command it starts killed when its fiber is interrupted. */
const dockerCall = <A>(work: () => Promise<A>): Effect.Effect<A, RuntimeAdapterError> =>
  adapterTry((signal) => withCallSignal(signal, work));

/** A launch's `docker` work: run to its end, so its failure path can remove what it made. */
const launchStep = <A>(work: () => Promise<A>): Effect.Effect<A, RuntimeAdapterError> =>
  adapterTry(() => work());

/** `docker events` reconnect backoff: a dropped stream is retried at once, a dead daemon slowly. */
const EVENT_STREAM_RECONNECT_MIN_MS = 1_000;
const EVENT_STREAM_RECONNECT_MAX_MS = 30_000;

/**
 * In-container path of the daemon control socket the workspace entrypoint (`sealantd boot`) listens on.
 * Mirrors `DEFAULT_CONTROL_SOCKET_PATH` in `sealantd/target.ts`; the gateway reaches this over the
 * docker-exec/socat relay (gateway-spec §2.1).
 */
const CONTROL_SOCKET_CONTAINER_PATH = "/run/sealant/control.sock";

/**
 * The control scope a container mounts at `/run/sealant` when its launch named one
 * (`RuntimeAdapterLaunchInput.controlScope`), on the container itself: `recover` and `locate` read
 * it back, whichever worker launched it. Absent, the scope is the container's name.
 */
const CONTROL_SCOPE_LABEL = "sealant.control-scope";

/**
 * `/run/sealant` when the workspace's processes reach the caller's `session.sock`
 * (`executorSockets.session`): searchable, never listable, and nothing in it writable but by its
 * owner. `control.sock` stays sealantd's alone (0600) and the staged secrets theirs (0700/0600).
 * Otherwise the scope is the owner's alone (0700), as it always was.
 */
const CONTROL_SCOPE_SESSION_MODE = 0o711;
const CONTROL_SCOPE_PRIVATE_MODE = 0o700;

/** Readiness-probe cadence and default budget (overridable via DockerRuntimeAdapterOptions). */
const READINESS_POLL_INTERVAL_MS = 250;
const DEFAULT_READINESS_TIMEOUT_MS = 120_000;
const DEFAULT_DOCKER_SERVICE_IMAGE = "docker:27.5.1-dind-rootless";
/** busybox's `ip`, pinned by index digest; `SEALANT_DOCKER_NETWORK_GUARD_IMAGE` replaces it. */
export const DEFAULT_NETWORK_GUARD_IMAGE =
  "busybox:1.37@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";

/**
 * Refuses the cloud instance metadata address in the network namespace it runs in: a `prohibit`
 * route to 169.254.169.254 and to AWS's IPv6 fd00:ec2::254, so a connection fails at once
 * (EACCES) instead of hanging. `replace` makes it idempotent. A kernel without IPv6 has no
 * `/proc/net/if_inet6` and no IPv6 route to refuse.
 */
const CLOUD_METADATA_GUARD_SCRIPT = [
  "set -e",
  "ip -4 route replace prohibit 169.254.169.254/32",
  "if [ -e /proc/net/if_inet6 ]; then ip -6 route replace prohibit fd00:ec2::254/128; fi",
].join("\n");

/**
 * `docker run` of the guard image in a container's network namespace (`CLOUD_METADATA_GUARD_SCRIPT`),
 * with `NET_ADMIN` that the container itself never holds. Always runc: the route goes into the
 * namespace the kernel routes for.
 */
export const cloudMetadataGuardArgv = (container: string, image: string): Array<string> =>
  networkGuardArgv(container, image, CLOUD_METADATA_GUARD_SCRIPT);

/**
 * `docker run` of the guard image in a container's network namespace with `script`, holding the
 * `NET_ADMIN` the container itself never does. Always runc: the routes go into the namespace the
 * kernel routes for.
 */
export const networkGuardArgv = (
  container: string,
  image: string,
  script: string,
): Array<string> => [
  "run",
  "--rm",
  "--runtime",
  "runc",
  "--network",
  `container:${container}`,
  "--cap-drop",
  "ALL",
  "--cap-add",
  "NET_ADMIN",
  "--user",
  "0",
  "--entrypoint",
  "sh",
  image,
  "-c",
  script,
];

/** What an operator does about a guard that cannot run. */
const NETWORK_GUARD_REMEDY =
  "Make the image pullable from the Docker host, or point SEALANT_DOCKER_NETWORK_GUARD_IMAGE at a reachable copy. A workspace that needs the address sets runtime.network.cloudMetadata.";

/** How long a measured DNS-server or host-address list is reused before it is read again. */
const EGRESS_FACTS_TTL_MS = 60_000;

/** A guard run's bound, a first pull included: a hung pull or daemon never holds a launch. */
const NETWORK_GUARD_TIMEOUT_MS = 60_000;
/** The worker's startup pull of the guard image. */
const NETWORK_GUARD_PULL_TIMEOUT_MS = 300_000;
const MINIMUM_VOLUME_API_VERSION = { major: 1, minor: 45 } as const;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for a container's readiness and its metadata guard together, and report the readiness
 * failure first: a container that exited early also fails its guard ("cannot join network of a
 * non-running container"), and its exit code and logs say more.
 */
const readyThenGuarded = async (ready: Promise<void>, guarded: Promise<void>): Promise<void> => {
  const [readiness, guard] = await Promise.allSettled([ready, guarded]);
  if (readiness.status === "rejected") throw readiness.reason;
  if (guard.status === "rejected") throw guard.reason;
};

export interface DockerCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface DockerCommandOptions {
  /**
   * Piped to the child's stdin (used for credential file injection so secret bytes never appear
   * in argv or `docker inspect`).
   */
  readonly input?: string;
  /** Kill the command and fail once it has run this long. Unset: no bound. */
  readonly timeoutMs?: number;
  /**
   * Kill the command and fail once this aborts: the caller gave the call up (its fiber was
   * interrupted, an `Effect.tryPromise` passes its signal), and a `docker` child must not outlive
   * it.
   */
  readonly signal?: AbortSignal;
}

export type DockerCommandRunner = (
  command: string,
  args: Array<string>,
  options?: DockerCommandOptions,
) => Promise<DockerCommandResult>;

export interface DockerRuntimeCatalog {
  readonly defaultRuntime?: string;
  readonly runtimes: ReadonlySet<string>;
}

export type DockerSshEndpointExposureStrategy = "host-published" | "container-network";

export type DockerRuntimeCatalogLoader = () => Promise<DockerRuntimeCatalog>;

/** One open `docker events` connection. */
export interface DockerEventStream {
  readonly kill: () => void;
}

/**
 * Opens a `docker events` stream: every line the CLI prints reaches `onLine` as it arrives, and
 * `onEnd` fires exactly once when the stream ends — with the failure when it did not end cleanly.
 * The default spawns the CLI against the configured socket; tests feed lines by hand.
 */
export type DockerEventStreamOpener = (input: {
  readonly args: readonly string[];
  readonly onLine: (line: string) => void;
  readonly onEnd: (error: unknown) => void;
}) => DockerEventStream;

/**
 * The file whose presence in a container's root makes sealantd boot in recovery mode (sealantd
 * `BootConfig::recovery`): the root of the container's filesystem is outside every capture root.
 */
export const RECOVERY_MARKER_NAME = ".sealantd-recovery";

interface DockerContainerAcquisition {
  readonly containerId: string;
  readonly adopted: boolean;
}

/**
 * A launch found an ENDED container of the same run under its name and was told to keep ended
 * ones (a capture workspace: that disk may hold the newest work). Nothing was removed.
 */
class DockerEndedContainerFound extends Error {
  public override readonly name = "DockerEndedContainerFound";

  public constructor(
    public readonly containerId: string,
    containerName: string,
  ) {
    super(
      `A stopped container of this run ('${containerName}', ${containerId}) still holds its disk; it is kept, not replaced, until its captures are confirmed saved or recovered.`,
    );
  }
}

/** What a launch has made so far, for its failure path (`cleanupFailedLaunch`, the policy). */
interface DockerLaunchState {
  acquisition: DockerContainerAcquisition | undefined;
  dockerService: DockerServiceProvision | undefined;
  egressNetworkName: string | undefined;
  proxyLaunched: boolean;
  /** The executor it created, adopted or found ended: from then on a capture launch keeps it. */
  executor: { readonly identity: RuntimeLaunchIdentity; readonly ended: boolean } | undefined;
}

interface DockerVolumeLaunchMountPlan {
  readonly mountArgsForIntent: (intent: RuntimeMountIntent) => readonly string[];
  readonly controlSocketMountArgs: readonly string[];
}

interface DockerServiceProvision {
  readonly networkName: string;
  readonly serviceName: string;
  readonly createdNetworkId: string | undefined;
  readonly acquisition: DockerContainerAcquisition;
}

export interface DockerExecutorNetworkHooks {
  readonly launched: (input: {
    readonly runId: string | undefined;
    readonly executor: string;
  }) => Effect.Effect<void, ExecutorReachError>;
  readonly removed: (executor: string) => Effect.Effect<void, ExecutorReachError>;
}

/** A launched or removed executor's resource reach could not be changed (`executorNetworks`). */
export class ExecutorReachError extends Schema.TaggedError<ExecutorReachError>()(
  "ExecutorReachError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** sealant's subnet pool for workspace egress networks, held in its table by name. */
export interface DockerWorkspaceSubnets {
  /** The network's subnet: the one it already holds, or a free one. Fails when none is free. */
  readonly allocate: (input: {
    readonly name: string;
    readonly owner: string;
  }) => Effect.Effect<string, WorkspaceSubnetError>;
  /** Idempotent: releasing a name that holds nothing does nothing. */
  readonly release: (name: string) => Effect.Effect<void, WorkspaceSubnetError>;
}

/** A workspace egress network's subnet could not be allocated or released. */
export class WorkspaceSubnetError extends Schema.TaggedError<WorkspaceSubnetError>()(
  "WorkspaceSubnetError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/**
 * Per-workspace egress (`SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS`, `docker-egress.ts`): every
 * workspace on a bridge network of its own, and the extended private-range guard in its network
 * namespace and its Docker service's.
 */
export interface DockerWorkspaceEgressOptions {
  readonly policy: DockerEgressPolicy;
  readonly subnets: DockerWorkspaceSubnets;
  /** Containers that join each workspace's network (`SEALANT_DOCKER_WORKSPACE_MIRROR_CONTAINERS`). */
  readonly mirrors?: ReadonlyArray<WorkspaceMirrorContainer>;
}

export interface DockerRuntimeAdapterOptions {
  readonly commandRunner?: DockerCommandRunner;
  readonly runtimeCatalogLoader?: DockerRuntimeCatalogLoader;
  readonly containerNamePrefix?: string;
  readonly autoRemove?: boolean;
  readonly verifyRunning?: boolean;
  /** Pinned rootless Docker-in-Docker image used for workspace-scoped Docker services. */
  readonly dockerServiceImage?: string;
  /**
   * The image that refuses the cloud metadata address (`SEALANT_DOCKER_NETWORK_GUARD_IMAGE`): run
   * for a moment with `NET_ADMIN` in each workspace's network namespace, and in its Docker
   * service's, unless the blueprint sets `runtime.network.cloudMetadata`. Needs a shell and busybox
   * or iproute2 `ip`. Defaults to a pinned busybox.
   */
  readonly networkGuardImage?: string;
  /**
   * Max time to wait for the in-workspace daemon's control socket to start accepting after the container
   * is up (the readiness probe in `launch`). Must exceed the worst-case `git clone` + boot; defaults to
   * 120s. Probing is gated on `verifyRunning`.
   */
  readonly readinessTimeoutMs?: number;
  /**
   * @deprecated The inner sshd was removed (gateway-spec §4.3): the gateway reaches the daemon control
   * socket, not an inner sshd, so no SSH port is published and this host has no effect. Retained on the
   * options shape only so existing callers (worker env wiring) keep type-checking; remove once the
   * worker drops the env var.
   */
  readonly sshBindHost?: string;
  /**
   * @deprecated Inner sshd removed (gateway-spec §4.3); there is no longer an `ssh://` endpoint to
   * publish or discover, so the exposure strategy has no effect. Retained for caller compatibility.
   */
  readonly sshEndpointExposureStrategy?: DockerSshEndpointExposureStrategy;
  readonly dockerSocketPath?: string;
  /**
   * Opt-in control-socket bind-mount fast path (gateway-spec §2.2). When set, the adapter bind-mounts
   * `<controlSocketHostDir>/<containerName>` (created 0700) at `/run/sealant` inside the container, so
   * the gateway can `net.connect` the daemon's `control.sock` directly on the host instead of bridging
   * with `docker exec` + socat. This requires the daemon to allow the gateway's host uid
   * (`SEALANT_ALLOWED_PEER_UIDS`); leave unset to keep the universal docker-exec reach (§2.1).
   */
  readonly controlSocketHostDir?: string;
  /**
   * Colon-separated absolute host roots under which mount-sourced workspaces may bind caller-owned
   * paths (`SEALANT_MOUNT_ALLOWED_STORE_ROOTS`, the operator-wide knob). Passed through to the
   * in-container daemon, which re-validates the host path at boot. Unset = launching a
   * mount-sourced blueprint fails (the API rejects such creates first; this is defense in depth).
   */
  readonly mountAllowedStoreRoots?: string;
  /**
   * Existing Docker named volumes backing canonical deployment paths. When present, every source
   * mount uses `volume-subpath`; there is no bind-mount fallback.
   */
  readonly volumeMappings?: readonly DockerVolumeMapping[];
  /**
   * An existing Docker network every workspace container joins (`SEALANT_DOCKER_WORKSPACE_NETWORK`).
   * A deployment that runs the control plane beside other services on a Compose network — Mend's
   * bundle with its session channel and bucket — names that network here so a workspace resolves
   * those services by name instead of needing them published on the host. The adapter never creates
   * or removes it. With the workspace Docker service on, the container joins this network beside
   * the per-workspace sidecar network at creation (Docker Engine 25 or newer). Unset: the daemon's
   * default bridge, as before.
   */
  readonly workspaceNetwork?: string;
  /**
   * Registry mirrors every workspace's Docker service asks first for a Docker Hub image
   * (`SEALANT_DOCKER_REGISTRY_MIRRORS`, parsed by `parseDockerRegistryMirrors`). The daemon falls
   * back to Docker Hub when a mirror fails. Unset: no mirror, as before.
   */
  readonly registryMirrors?: readonly string[];
  /**
   * The container on this Docker host that serves `registryMirrors`
   * (`SEALANT_DOCKER_REGISTRY_MIRROR_CONTAINER`). The Docker service stays on its own network,
   * because its daemon answers unauthenticated on 2375 and must not be reachable from another
   * workspace. The mirror container joins that network instead, under each mirror's host name, and
   * leaves it before the network is removed. Joining is best effort: a mirror container that is
   * missing or stopped leaves the daemon to fall back to Docker Hub. Unset: the mirrors must be
   * reachable from the Docker service's own network some other way.
   */
  readonly registryMirrorContainer?: string;
  /** Test seam for `watchExits`: how a `docker events` stream is opened. */
  readonly eventStreamOpener?: DockerEventStreamOpener;
  /**
   * Resource reach (`../resources`): told when an executor runs, so the instances its workspace
   * may reach join its reach network before the launch reports ready, and when it is removed, so
   * that network goes with it. A hook that fails is logged and never fails the launch or the stop:
   * the resource reconciler's tick converges what it left.
   */
  readonly executorNetworks?: DockerExecutorNetworkHooks;
  /**
   * How long a planned stop waits after SIGTERM before Docker kills the container
   * (`docker stop -t`, `SEALANT_DOCKER_STOP_GRACE_SECONDS`). sealantd flushes its capture queue
   * on SIGTERM; a capture-sourced workspace's unsaved work lives in that queue, so the window is
   * generous. Defaults to 120 s. A fenced stop skips it.
   */
  readonly stopGraceSeconds?: number;
  /**
   * The same window for a capture-sourced workspace (`SEALANT_DOCKER_CAPTURE_STOP_GRACE_SECONDS`):
   * its daemon's final flush ships until everything is registered, bulk included, so it gets far
   * longer. Defaults to 3600 s.
   */
  readonly captureStopGraceSeconds?: number;
  /**
   * The workspace container's own StopTimeout (`SEALANT_DOCKER_CONTAINER_STOP_TIMEOUT_SECONDS`):
   * what a stop Sealant did not plan gives sealantd after SIGTERM — a plain `docker stop`, and
   * dockerd's own shutdown and restore, which honor each container's StopTimeout over their own
   * `shutdown-timeout`. Bounded so `systemctl stop docker` ends inside systemd's 90 s stop timeout;
   * a longer one made dockerd outlast it, get SIGKILLed, leave the workspace running, then wait the
   * whole timeout in "Restoring containers" before it started anything. A workspace killed there
   * loses no capture: its staging is on its disk, the container is kept, and recovery ships it.
   * A planned stop still gives the full grace (`docker stop -t`, from `STOP_GRACE_LABEL`).
   * Defaults to 60 s; never above the planned grace.
   */
  readonly containerStopTimeoutSeconds?: number;
  /**
   * Memory limits for each workspace container and its Docker service
   * (`SEALANT_DOCKER_WORKSPACE_MEMORY_LIMIT`, `SEALANT_DOCKER_SERVICE_MEMORY_LIMIT`; see
   * `docker-memory-limits.ts`). `auto` is a share of the Docker host's memory, read once from
   * `docker info`. Unset: no limit and no OOM score, as before.
   */
  readonly memory?: DockerMemoryPolicy;
  /**
   * Per-workspace egress networks and the extended private-range guard. Exclusive with
   * `workspaceNetwork`: a workspace on its own network never joins a shared one. Unset: the shared
   * network (or the daemon's default bridge) and the metadata-only guard, as before.
   */
  readonly egress?: DockerWorkspaceEgressOptions;
  /**
   * Run a workspace whose policy is restricted, or that has a brokered secret, behind its own
   * egress proxy (`<name>-proxy`, `egress-proxy-orchestrator.ts`). Needs `egress` (the subnet pool
   * and the guard) and `controlSocketHostDir` (the proxy's admin socket lives there). Unset: such
   * a workspace is refused before launch, never run without its proxy.
   */
  /**
   * Where each workspace's sealantd reports (`SEALANTD_SENTRY_DSN`); every launch also hands its
   * daemon the launching span. Absent: daemons join the launch's trace and export nothing.
   */
  readonly daemonTelemetry?: DaemonSentryConfig;
  readonly egressProxy?: {
    /** `SEALANT_EGRESS_PROXY_IMAGE`; defaults to `DEFAULT_EGRESS_PROXY_IMAGE`. */
    readonly image?: string;
    /** See `EgressProxyOrchestratorOptions.ownControlDirectory` (tests that do not run as root). */
    readonly ownControlDirectory?: (directory: string) => Promise<void>;
    /** See `EgressProxyOrchestratorOptions.telemetryHosts`. */
    readonly telemetryHosts?: ReadonlyArray<string>;
  };
}

/** `docker stop -t` for a planned stop: long enough for sealantd's SIGTERM flush to ship. */
export const DEFAULT_DOCKER_STOP_GRACE_SECONDS = 120;

/** The planned-stop window of a capture-sourced workspace container. */
export const DEFAULT_DOCKER_CAPTURE_STOP_GRACE_SECONDS = 3600;

/**
 * A workspace container's own StopTimeout: inside systemd's default 90 s stop timeout for
 * `docker.service` with room for dockerd's 5 s shutdown grace and its own teardown.
 */
export const DEFAULT_DOCKER_CONTAINER_STOP_TIMEOUT_SECONDS = 60;

/**
 * The label that carries a workspace container's planned-stop grace in seconds: its StopTimeout
 * is bounded (`containerStopTimeoutSeconds`), so a planned stop reads its grace here.
 */
export const STOP_GRACE_LABEL = "sealant.stop-grace";

/** A whole number of seconds above zero as `docker inspect` prints it; `undefined` otherwise. */
const positiveSeconds = (value: string | undefined): number | undefined => {
  const trimmed = value?.trim() ?? "";
  return /^\d+$/.test(trimmed) && Number(trimmed) > 0 ? Number(trimmed) : undefined;
};

/**
 * Docker's own grammar for a network name (`docker network create`): the value lands in argv, so
 * anything else is refused at construction rather than at the first launch.
 */
const DOCKER_NETWORK_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

const assertDockerNetworkName = (name: string): string => {
  if (!DOCKER_NETWORK_NAME_PATTERN.test(name)) {
    throw new Error(
      `SEALANT_DOCKER_WORKSPACE_NETWORK is not a valid Docker network name: ${JSON.stringify(name)}.`,
    );
  }
  return name;
};

/** Docker's grammar for a container name is a network name's; the value lands in argv. */
const assertDockerContainerName = (name: string): string => {
  if (!DOCKER_NETWORK_NAME_PATTERN.test(name)) {
    throw new Error(
      `SEALANT_DOCKER_REGISTRY_MIRROR_CONTAINER is not a valid Docker container name: ${JSON.stringify(name)}.`,
    );
  }
  return name;
};

/** The `docker` CLI against one socket, its output buffered (10 MB at most). */
export const createDockerCommandRunner = (dockerSocketPath: string): DockerCommandRunner => {
  return async (command, args, options) => {
    const pendingResult = execFileAsync(command, args, {
      maxBuffer: 1024 * 1024 * 10,
      ...(options?.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
      env: childProcessEnv({ set: { DOCKER_HOST: `unix://${dockerSocketPath}` } }),
    });

    // promisify(execFile) exposes the spawned child on the returned promise; write the payload to
    // its stdin so the content never appears in argv.
    if (options?.input !== undefined) {
      const stdin = pendingResult.child.stdin;

      if (stdin !== null && stdin !== undefined) {
        // If the child already exited (e.g. the image lacks `base64`), writing to the closed pipe
        // emits an EPIPE 'error' on stdin; with no listener that throws as an uncaught exception
        // and crashes the worker. Swallow it here — the real failure still surfaces via the
        // awaited non-zero exit / stderr below.
        stdin.on("error", () => {});
        stdin.end(options.input);
      }
    }

    const result = await pendingResult;

    return {
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
};

/** The live `docker events` stream against `dockerSocketPath`, reconnected by its caller. */
export const createDefaultEventStreamOpener = (
  dockerSocketPath: string,
): DockerEventStreamOpener => {
  return ({ args, onLine, onEnd }) => {
    const child = spawn("docker", [...args], {
      env: childProcessEnv({ set: { DOCKER_HOST: `unix://${dockerSocketPath}` } }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let ended = false;
    const end = (error: unknown): void => {
      if (ended) return;
      ended = true;
      onEnd(error);
    };
    let stderr = "";
    if (child.stdout !== null) {
      createInterface({ input: child.stdout }).on("line", onLine);
    }
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-4096);
    });
    child.on("error", (error) => end(error));
    child.on("close", (code) => {
      end(
        code === 0 || code === null
          ? undefined
          : new Error(`docker events exited with ${code}: ${stderr.trim()}`),
      );
    });
    return {
      kill: () => {
        child.kill();
      },
    };
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** A failed `docker kill` in words: its message, or what it rejected with. */
const describeKillFailure = (failure: unknown): string => {
  if (failure instanceof Error) return failure.message;
  if (typeof failure === "string") return failure;
  return JSON.stringify(failure) ?? "unknown failure";
};

/**
 * One `docker events --format '{{json .}}'` line as an exit event, or undefined when the line is
 * not a container `die` for one of this adapter's containers (the stream is filtered daemon-side,
 * but a line is still checked structurally before it is trusted). The exit code rides
 * `Actor.Attributes.exitCode` as a string.
 */
interface DockerDieEvent {
  readonly resourceId: string;
  readonly exitCode: number | undefined;
}

const parseDockerDieEvent = (line: string, namePrefix: string): DockerDieEvent | undefined => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.Type !== "container" || parsed.Action !== "die") {
    return undefined;
  }
  const actor = isRecord(parsed.Actor) ? parsed.Actor : undefined;
  const attributes = actor !== undefined && isRecord(actor.Attributes) ? actor.Attributes : {};
  const resourceId =
    typeof actor?.ID === "string" && actor.ID.length > 0
      ? actor.ID
      : typeof parsed.id === "string" && parsed.id.length > 0
        ? parsed.id
        : undefined;
  if (resourceId === undefined) return undefined;
  const name = attributes.name;
  if (typeof name !== "string" || !name.startsWith(namePrefix)) return undefined;
  const exitCodeRaw = attributes.exitCode;
  const exitCode =
    typeof exitCodeRaw === "string" && /^\d+$/.test(exitCodeRaw) ? Number(exitCodeRaw) : undefined;
  return { resourceId, exitCode };
};

const loadRuntimeCatalogFromDockerSocket = async (
  dockerSocketPath: string,
): Promise<DockerRuntimeCatalog> => {
  const body = await new Promise<string>((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath: dockerSocketPath,
        path: "/info",
        method: "GET",
      },
      (response) => {
        if (response.statusCode === undefined) {
          reject(createAdapterError("adapter-unavailable", "Docker info returned no status code."));
          return;
        }

        let responseBody = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          responseBody += chunk;
        });
        response.on("end", () => {
          if (response.statusCode !== 200) {
            reject(
              createAdapterError(
                "adapter-unavailable",
                `Docker info request failed with status ${response.statusCode}.`,
              ),
            );
            return;
          }

          resolve(responseBody);
        });
      },
    );

    request.on("error", (error) => {
      reject(
        createAdapterError(
          "adapter-unavailable",
          `Docker info request failed on socket '${dockerSocketPath}': ${error.message}`,
        ),
      );
    });
    request.end();
  });

  let parsedInfo: unknown;
  try {
    parsedInfo = JSON.parse(body);
  } catch {
    throw createAdapterError("adapter-unavailable", "Docker info returned invalid JSON.");
  }

  const info =
    typeof parsedInfo === "object" && parsedInfo !== null
      ? (parsedInfo as { DefaultRuntime?: unknown; Runtimes?: unknown })
      : undefined;
  const runtimes =
    info !== undefined && typeof info.Runtimes === "object" && info.Runtimes !== null
      ? new Set(Object.keys(info.Runtimes))
      : new Set<string>();
  const defaultRuntime = typeof info?.DefaultRuntime === "string" ? info.DefaultRuntime : undefined;

  return {
    ...(defaultRuntime === undefined ? {} : { defaultRuntime }),
    runtimes,
  };
};

const createAdapterError = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });

// `docker rm -f` / `docker inspect` against a missing container fail with "No such container"
// (or "No such object", depending on the CLI path) on stderr, surfaced in the execFile error
// message and `.stderr`. That is the one failure `stop` treats as success — the container is
// already gone. `stop` double-checks structurally (a follow-up inspect) before failing, so this
// prose match is a fast path, not the load-bearing mechanism.
export const isNoSuchContainerError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  const stderr = "stderr" in error ? error.stderr : undefined;
  const text = typeof stderr === "string" ? `${error.message}\n${stderr}` : error.message;
  return /no such (container|object)/i.test(text);
};

// `docker image inspect` of an image this host does not have: "No such image" (or "No such
// object", depending on the CLI path).
const isNoSuchImageError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  const stderr = "stderr" in error ? error.stderr : undefined;
  const text = typeof stderr === "string" ? `${error.message}\n${stderr}` : error.message;
  return /no such (image|object)/i.test(text);
};

// `docker network rm` / `docker network inspect` against a missing network: "network X not found"
// (the daemon) or "No such network: X" (the CLI).
const isNoSuchNetworkError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  const stderr = "stderr" in error ? error.stderr : undefined;
  const text = typeof stderr === "string" ? `${error.message}\n${stderr}` : error.message;
  return /no such network|network \S+ not found/i.test(text);
};

/**
 * `docker rm` refused because another removal of the same container is under way (a planned stop
 * and the exit reconciler removing the same ended container): not a failure of the stop, which
 * waits for that removal instead.
 */
/** The Docker CLI relayed the daemon's own error answer (the request was answered, not lost). */
export const isDaemonErrorResponse = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  const stderr = "stderr" in error ? error.stderr : undefined;
  const text = typeof stderr === "string" ? `${error.message}\n${stderr}` : error.message;
  return /error response from daemon/i.test(text);
};

const isRemovalInProgressError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  const stderr = "stderr" in error ? error.stderr : undefined;
  const text = typeof stderr === "string" ? `${error.message}\n${stderr}` : error.message;
  return /removal of container .* is already in progress/i.test(text);
};

/** How long a stop waits on another removal of the same container before it reports failure. */
const CONCURRENT_REMOVAL_WAIT_MS = 30_000;
const CONCURRENT_REMOVAL_POLL_MS = 250;

/** A run id as a container name token: lowercase, `[a-z0-9_.-]`, at most 48 characters. */
export const normalizeContainerToken = (value: string): string => {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 48);
};

const buildContainerName = (input: RuntimeAdapterLaunchInput, prefix: string): string => {
  // Deterministic per-run name: a redelivered / reaper-republished / concurrent launch of the SAME
  // run resolves to the SAME container (find-or-create/adopt), never a duplicate (#4 double-launch).
  // We deliberately key on runId ONLY (no image/epoch suffix) so there is exactly one container per run.
  if (input.runId !== undefined) {
    const runToken = normalizeContainerToken(input.runId) || "run";
    return `${prefix}-${runToken}`;
  }
  // Fallback (no runId, e.g. ad-hoc/test launches): keep the legacy unique-per-launch name.
  const repositoryToken =
    normalizeContainerToken(input.publication.image.repository) || "workspace";
  const tagToken = normalizeContainerToken(input.publication.image.tag) || "latest";
  const suffix = Date.now().toString(36);
  return `${prefix}-${repositoryToken}-${tagToken}-${suffix}`;
};

/**
 * Caller/project (`runtime.userEnv`) `-e` args. Emitted FIRST in the `docker run` argv: docker
 * applies last-wins for duplicate `-e` flags, so everything platform-owned emitted later — the
 * sidecar `DOCKER_HOST`, clone auth, `SEALANT_*` controls, `platformEnv`, `credentialEnv` — beats
 * a user entry. Reserved-name validation already forbids those collisions at parse time; this
 * ordering is defense in depth, unlike legacy `runtime.env`, which keeps its historical
 * late-emission reach for stored-spec compatibility.
 */
const userEnvArgs = (input: RuntimeAdapterLaunchInput): Array<string> => {
  return Object.entries(input.blueprint.runtime.userEnv).flatMap(([key, value]) => [
    "-e",
    `${key}=${value}`,
  ]);
};

/** The capture source's boot env as `-e` args (see `captureSourceEnv` for the contract). */
const captureSourceEnvArgs = (
  source: Extract<
    RuntimeAdapterLaunchInput["blueprint"]["sources"]["workspace"],
    { kind: "capture" }
  >,
  stopGraceSeconds: number,
  launchId: string | undefined,
): Array<string> =>
  captureSourceEnv(source, {
    stopGraceMs: stopGraceSeconds * 1000,
    launchId,
  }).flatMap(([key, value]) => ["-e", `${key}=${value}`]);

const envArgsFromBlueprint = (
  input: RuntimeAdapterLaunchInput,
  mountAllowedStoreRoots: string | undefined,
  /** The capture container's `--stop-timeout`: its shutdown final flush is bounded inside it. */
  captureStopGraceSeconds: number,
): Array<string> => {
  const source = input.blueprint.sources.workspace;
  const runtimeEnvArgs = Object.entries(input.blueprint.runtime.env).flatMap(([key, value]) =>
    (source.kind === "capture" &&
      source.harnessHome !== undefined &&
      key === CAPTURE_HARNESS_HOME_ENV) ||
    CAPTURE_SOURCE_ONLY_ENV.has(key)
      ? []
      : ["-e", `${key}=${value}`],
  );

  // The image carries every supported harness CLI; WHICH one this workspace
  // fronts is a launch fact, so its boot env is injected here rather than
  // baked as image ENV. Old per-harness images keep working: run env wins.
  const harnessIntegration = getHarnessIntegration(input.blueprint.harness.id);
  const harnessEnvArgs =
    harnessIntegration === undefined
      ? []
      : [
          "-e",
          `SEALANT_HARNESS_BANNER=Starting ${input.blueprint.harness.id} workspace`,
          "-e",
          `SEALANT_HARNESS_LAUNCH_COMMAND=${harnessIntegration.launchCommand}`,
        ];

  // Bindable mounts (sealantd ADR-0014): the roots the daemon may bind, and the binds to apply
  // before the harness starts. A standby source's own root rides SEALANT_WORKSPACE_MOUNT_HOST_PATH.
  const bindableEnv = bindableMountsEnv(input.blueprint);
  const bindsEnvValue = bindsEnv(input.binds);
  const bindEnvArgs = [
    ...(bindableEnv === undefined ? [] : ["-e", `SEALANT_BINDABLE_MOUNTS=${bindableEnv}`]),
    ...(bindsEnvValue === undefined ? [] : ["-e", `SEALANT_BINDS=${bindsEnvValue}`]),
  ];
  const sourceEnvArgs =
    source.kind === "standby"
      ? [
          "-e",
          "SEALANT_WORKSPACE_SOURCE=standby",
          "-e",
          `SEALANT_WORKSPACE_MOUNT_HOST_PATH=${source.rootPath}`,
          "-e",
          `SEALANT_MOUNT_ALLOWED_STORE_ROOTS=${mountAllowedStoreRoots ?? ""}`,
        ]
      : source.kind === "mount"
        ? // Mount-sourced workspace: the working directory is a caller-owned bind-mount. This is
          // sealantd's boot contract for mount mode — it skips clone/clone-auth, verifies the
          // mountpoint is established + writable, and re-validates the host path against the same
          // allowlist. Older daemons fail boot on the unknown source mode, the safe outcome.
          [
            "-e",
            "SEALANT_WORKSPACE_SOURCE=mount",
            "-e",
            `SEALANT_WORKSPACE_MOUNT_HOST_PATH=${source.hostPath}`,
            "-e",
            `SEALANT_MOUNT_ALLOWED_STORE_ROOTS=${mountAllowedStoreRoots ?? ""}`,
          ]
        : source.kind === "capture"
          ? // Capture-sourced workspace (sealantd ADR-0015): nothing mounted, nothing cloned by
            // the platform. The daemon materialises the worktree from the session channel onto the
            // container's own disk; its credential (`SEALANT_CAPTURE_TOKEN`) rides the secret env
            // file, never argv.
            captureSourceEnvArgs(source, captureStopGraceSeconds, input.launchId)
          : [
              "-e",
              `SEALANT_WORKSPACE_REPO_URL=${source.url}`,
              // No ref env at all when unset: sealantd then clones the remote's default branch.
              ...(source.ref === undefined
                ? []
                : ["-e", `SEALANT_WORKSPACE_REPO_REF=${source.ref}`]),
            ];
  return [
    ...sourceEnvArgs,
    ...bindEnvArgs,
    "-e",
    `SEALANT_OCI_RUNTIME=${input.blueprint.runtime.ociRuntime}`,
    ...harnessEnvArgs,
    ...runtimeEnvArgs,
  ];
};

/**
 * The `-v` bind for a mount-sourced workspace: the caller-owned host directory becomes the runtime
 * working directory. No `:ro` and no cleanup anywhere in stop/reap — the path is caller-owned and
 * must survive every lifecycle transition (stop, restart, expire, reap).
 */
const workspaceMountArgs = (
  input: RuntimeAdapterLaunchInput,
  mountArgsForIntent: (intent: RuntimeMountIntent) => readonly string[] = dockerBindArgsForIntent,
): Array<string> => {
  const source = input.blueprint.sources.workspace;
  if (source.kind === "standby") {
    // The ROOT, hidden; the daemon binds the working directory to one of its subdirectories.
    return [
      ...mountArgsForIntent({
        sourcePath: source.rootPath,
        mountPath: STANDBY_ROOT_MOUNT_PATH,
        readOnly: false,
        purpose: "workspace-root",
      }),
    ];
  }
  if (source.kind !== "mount") {
    return [];
  }
  return [
    ...mountArgsForIntent({
      sourcePath: source.hostPath,
      mountPath: input.blueprint.runtime.workingDirectory,
      readOnly: false,
      purpose: "workspace",
    }),
  ];
};

/**
 * `-v` binds for the ADDITIONAL caller-owned mounts beside the primary source. `readOnly` (the
 * blueprint default) appends `:ro` — extra mounts widen what the workspace can see, not where its
 * work product lands. Same caller-owned guarantee as the primary mount: no cleanup anywhere in
 * stop/reap. The control plane has already enforced the allowlist and rejected container paths
 * overlapping the working directory.
 */
const extraMountArgs = (
  input: RuntimeAdapterLaunchInput,
  mountArgsForIntent: (intent: RuntimeMountIntent) => readonly string[] = dockerBindArgsForIntent,
): Array<string> => {
  return input.blueprint.sources.mounts.flatMap((mount) => {
    let purpose: RuntimeMountIntent["purpose"] = "extra-mount";
    if (mount.bindable) {
      purpose = "extra-mount-root";
    } else if (mount.mountPath === mount.hostPath) {
      purpose = "git-common";
    }
    return [
      ...mountArgsForIntent({
        sourcePath: mount.hostPath,
        // A bindable mount's root goes to its hidden root path; the daemon owns the declared path.
        mountPath: mount.bindable ? bindRootMountPath(mount.mountPath) : mount.mountPath,
        readOnly: mount.readOnly,
        purpose,
      }),
    ];
  });
};

/**
 * Build the in-container shell command that writes one injected credential file from stdin.
 *
 * The path is embedded double-quoted inside the script so `$HOME` expands inside the container
 * shell (design doc §6: the codex path is literally `$HOME/.codex/auth.json`). Paths come from
 * our own injection planner, but the command is still built defensively: any shell-metacharacter
 * beyond `$` is rejected rather than interpolated, and the mode is schema-validated octal.
 */
const supportForInput = (
  input: RuntimeAdapterSupportInput,
  egress: boolean,
  proxy: boolean,
): RuntimeAdapterSupport => {
  const targetRuntime = input.blueprint.target.runtime.family;

  if (targetRuntime !== "auto" && targetRuntime !== "docker") {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime",
      message: "The Docker runtime adapter only supports target.runtime.family of auto or docker.",
    });
  }

  if (input.blueprint.runtime.persistence !== "ephemeral") {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: "The Docker runtime adapter currently supports only ephemeral workspaces.",
    });
  }

  if (!input.blueprint.runtime.network.outbound) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: "The Docker runtime adapter currently requires outbound network access.",
    });
  }

  // gVisor's netstack takes its routes when the sandbox starts and ignores the namespace's own,
  // so no guard reaches it: with per-workspace egress, whose private-range guard nothing opens,
  // it never launches.
  if (egress && input.blueprint.runtime.ociRuntime === "runsc") {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "The Docker runtime adapter cannot refuse private addresses inside a gVisor (runsc) workspace, and this host runs every workspace behind that guard. Use runc.",
    });
  }
  // Without it, such a workspace launches only with the metadata address open.
  if (
    input.blueprint.runtime.ociRuntime === "runsc" &&
    !input.blueprint.runtime.network.cloudMetadata
  ) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "The Docker runtime adapter cannot refuse the cloud metadata address inside a gVisor (runsc) workspace. Use runc, or set runtime.network.cloudMetadata to launch it with the address reachable.",
    });
  }

  // Fail closed (§8.3): a policy this runtime cannot enforce is refused, never downgraded.
  const policy = input.blueprint.networkPolicy;
  if (policy?.requireVmIsolation === true) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "runtime-requirement-unsupported",
      message:
        "This workspace's policy requires its own VM, and a Docker workspace is a container on a shared kernel. Switch the runtime to Host VM (host-vm).",
    });
  }
  if (policy?.mode === "restricted" && input.blueprint.tooling.services?.docker?.enabled === true) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "runtime-requirement-unsupported",
      message:
        "Restricted egress cannot be enforced on Docker inside a Docker workspace: its Docker service reaches the network on its own, past the egress proxy. Turn Docker off for this workspace, or switch the runtime to Host VM (host-vm).",
    });
  }
  if (needsEgressProxy(input.blueprint) && !proxy) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "runtime-requirement-unsupported",
      message:
        "This workspace needs its own egress proxy (restricted egress or a brokered secret), and this deployment's Docker workers run none. Ask the operator to configure per-workspace egress networks (SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS) with the egress proxy.",
    });
  }

  if (
    input.blueprint.runtime.envFrom.length > 0 ||
    input.blueprint.runtime.kubernetes.serviceAccountName !== undefined
  ) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "Cluster env references (runtime.envFrom, kubernetes.serviceAccountName) resolve only on Kubernetes runtimes.",
    });
  }

  return parseRuntimeAdapterSupport({ supported: true });
};

export class DockerRuntimeAdapter implements RuntimeAdapter {
  public readonly id = "docker" as const;

  /**
   * An exited container keeps its writable layer, its sidecar and its network until `rm`: the
   * worker stops in two phases (`end`, the record, `remove`), and the exit reconciler removes the
   * remains of a `stopped` instance whose removal was never recorded.
   */
  public readonly keepsRemains = true;

  private readonly commandRunner: DockerCommandRunner;

  private readonly runtimeCatalogLoader: DockerRuntimeCatalogLoader;

  private readonly containerNamePrefix: string;

  private readonly autoRemove: boolean;

  private readonly verifyRunning: boolean;

  private readonly dockerServiceImage: string;
  private readonly networkGuardImage: string;

  private readonly readinessTimeoutMs: number;

  private readonly controlSocketHostDir: string | undefined;

  /** Each container mounts its own scope of `controlSocketHostDir` at `/run/sealant`. */
  public readonly hasControlScopes: boolean;

  private readonly mountAllowedStoreRoots: string | undefined;

  private readonly volumeMappings: readonly DockerVolumeMapping[] | undefined;

  private readonly workspaceNetwork: string | undefined;

  private readonly registryMirrors: readonly string[];

  private readonly registryMirrorContainer: string | undefined;

  private readonly allowedStoreRoots: readonly string[];

  private readonly eventStreamOpener: DockerEventStreamOpener;

  private readonly stopGraceSeconds: number;
  private readonly captureStopGraceSeconds: number;
  private readonly containerStopTimeoutSeconds: number;
  private readonly executorNetworks: DockerExecutorNetworkHooks | undefined;
  private readonly memoryPolicy: DockerMemoryPolicy | undefined;
  private readonly egress: DockerWorkspaceEgressOptions | undefined;
  private readonly daemonTelemetry: DaemonSentryConfig | undefined;
  private readonly proxies: EgressProxyOrchestrator | undefined;
  /** Whether the engine makes isolated internal bridges, once proved (`probeIsolatedGatewaySupport`). */
  private isolatedGatewayProved = false;
  /** The Docker Engine's version, once read (`reversePathNetworkArgs`): a failed read is tried again. */
  private engineVersionRead: string | undefined;
  /** Docker's namespace DNS servers and the host's detected public addresses, read lately. */
  private dnsServersRead:
    | { readonly at: number; readonly servers: ReadonlyArray<Cidr> }
    | undefined;
  private hostAddressesRead:
    | { readonly at: number; readonly addresses: ReadonlyArray<Cidr> }
    | undefined;
  /** The policy resolved against the host, once it has been: a failed read is tried again. */
  private memoryLimitsResolved: DockerMemoryLimits | undefined;

  public constructor(options: DockerRuntimeAdapterOptions = {}) {
    const dockerSocketPath = options.dockerSocketPath ?? "/var/run/docker.sock";

    this.commandRunner = underCallSignal(
      options.commandRunner ?? createDockerCommandRunner(dockerSocketPath),
    );
    this.eventStreamOpener =
      options.eventStreamOpener ?? createDefaultEventStreamOpener(dockerSocketPath);
    this.runtimeCatalogLoader =
      options.runtimeCatalogLoader ?? (() => loadRuntimeCatalogFromDockerSocket(dockerSocketPath));
    this.containerNamePrefix = options.containerNamePrefix ?? "sealant";
    this.autoRemove = options.autoRemove ?? false;
    this.verifyRunning = options.verifyRunning ?? true;
    this.dockerServiceImage = options.dockerServiceImage ?? DEFAULT_DOCKER_SERVICE_IMAGE;
    this.networkGuardImage = options.networkGuardImage ?? DEFAULT_NETWORK_GUARD_IMAGE;
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
    this.stopGraceSeconds = options.stopGraceSeconds ?? DEFAULT_DOCKER_STOP_GRACE_SECONDS;
    this.captureStopGraceSeconds =
      options.captureStopGraceSeconds ?? DEFAULT_DOCKER_CAPTURE_STOP_GRACE_SECONDS;
    this.containerStopTimeoutSeconds =
      options.containerStopTimeoutSeconds ?? DEFAULT_DOCKER_CONTAINER_STOP_TIMEOUT_SECONDS;
    this.executorNetworks = options.executorNetworks;
    this.memoryPolicy = options.memory;
    this.controlSocketHostDir = options.controlSocketHostDir;
    this.hasControlScopes = options.controlSocketHostDir !== undefined;
    this.mountAllowedStoreRoots = options.mountAllowedStoreRoots;
    this.volumeMappings = options.volumeMappings;
    this.workspaceNetwork =
      options.workspaceNetwork === undefined
        ? undefined
        : assertDockerNetworkName(options.workspaceNetwork);
    if (options.egress !== undefined && options.workspaceNetwork !== undefined) {
      throw new Error(
        "SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS and SEALANT_DOCKER_WORKSPACE_NETWORK cannot both be set: a workspace on its own egress network never joins a shared one.",
      );
    }
    this.egress = options.egress;
    this.daemonTelemetry = options.daemonTelemetry;
    if (options.egressProxy !== undefined) {
      const controlDir = options.controlSocketHostDir;
      const egress = options.egress;
      if (egress === undefined || controlDir === undefined) {
        throw new Error(
          "The egress proxy needs per-workspace egress (SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS) and the control socket directory (WORKSPACE_CONTROL_SOCKET_HOST_DIR).",
        );
      }
      const volumeMappings = options.volumeMappings;
      this.proxies = new EgressProxyOrchestrator({
        run: this.commandRunner,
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
    } else {
      this.proxies = undefined;
    }
    this.registryMirrors = options.registryMirrors ?? [];
    this.registryMirrorContainer =
      options.registryMirrorContainer === undefined
        ? undefined
        : assertDockerContainerName(options.registryMirrorContainer);
    this.allowedStoreRoots =
      options.volumeMappings === undefined
        ? []
        : assertDockerVolumeConfiguration({
            mappings: options.volumeMappings,
            mountAllowedStoreRoots: options.mountAllowedStoreRoots,
            controlSocketHostDir: options.controlSocketHostDir,
          });
  }

  /**
   * Build the legacy control-socket bind mount with its original recursive mkdir behavior. A
   * scope the launch names, or one the workspace's processes reach `session.sock` in, is given its
   * mode (`mode`), and must be a directory, never a link: the caller may have made it, and bound
   * its sockets in it, before the launch. Nothing in it is removed.
   */
  private async buildControlSocketMountArgs(
    scope: string,
    mode: number | undefined,
  ): Promise<string[]> {
    if (this.controlSocketHostDir === undefined) {
      return [];
    }
    const hostDir = joinPath(this.controlSocketHostDir, scope);
    await mkdir(hostDir, { recursive: true, mode: CONTROL_SCOPE_PRIVATE_MODE });
    if (mode !== undefined) {
      const found = await lstat(hostDir);
      if (!found.isDirectory()) {
        throw createAdapterError(
          "adapter-unavailable",
          `The control scope '${scope}' in ${this.controlSocketHostDir} is not a directory; refusing to mount it.`,
        );
      }
      await chmod(hostDir, mode);
    }
    return ["-v", `${hostDir}:/run/sealant`];
  }

  /** The control scope a container was launched with (its label), or undefined when it has none. */
  private async controlScopeOf(container: string): Promise<string | undefined> {
    if (this.controlSocketHostDir === undefined) return undefined;
    try {
      const result = await this.commandRunner("docker", [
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
  }

  private async isContainerNameAbsent(containerName: string): Promise<boolean> {
    try {
      const result = await this.commandRunner("docker", [
        "inspect",
        "--format",
        "{{.Id}}",
        containerName,
      ]);
      if (result.stdout.trim().length > 0) return false;
    } catch (error) {
      if (isNoSuchContainerError(error)) return true;
    }

    // An empty or failed inspect is inconclusive. A successful exact-name listing provides a second,
    // structural absence check without treating daemon failures as "not found".
    try {
      const result = await this.commandRunner("docker", [
        "container",
        "ls",
        "--all",
        "--filter",
        `name=^/${containerName}$`,
        "--format",
        "{{.ID}}",
      ]);
      return result.stdout.trim().length === 0;
    } catch {
      return false;
    }
  }

  private async assertDockerVolumeSupport(): Promise<void> {
    const result = await this.commandRunner("docker", [
      "version",
      "--format",
      "{{.Client.APIVersion}}|{{.Server.APIVersion}}",
    ]);
    const [clientVersion, serverVersion] = result.stdout.trim().split("|");
    const supportsMinimum = (version: string | undefined): boolean => {
      if (version === undefined) return false;
      const match = /^(\d+)\.(\d+)$/.exec(version);
      if (match === null) return false;
      const major = Number(match[1]);
      const minor = Number(match[2]);
      return (
        major > MINIMUM_VOLUME_API_VERSION.major ||
        (major === MINIMUM_VOLUME_API_VERSION.major && minor >= MINIMUM_VOLUME_API_VERSION.minor)
      );
    };
    if (!supportsMinimum(clientVersion) || !supportsMinimum(serverVersion)) {
      throw createAdapterError(
        "adapter-unavailable",
        `Strict Docker volume mounts require Docker client and server API >= 1.45 (reported client ${clientVersion ?? "unknown"}, server ${serverVersion ?? "unknown"}).`,
      );
    }
  }

  private async assertDockerVolumesExist(
    mounts: readonly ResolvedDockerVolumeMount[],
  ): Promise<void> {
    const volumeNames = new Set(mounts.map((mount) => mount.mapping.volumeName));
    for (const volumeName of volumeNames) {
      try {
        await this.commandRunner("docker", ["volume", "inspect", volumeName]);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw createAdapterError(
          "adapter-unavailable",
          `Required Docker volume '${volumeName}' is unavailable; deployment must create and mount it before worker startup: ${message}`,
        );
      }
    }
  }

  private async prepareVolumeLaunchMounts(
    input: RuntimeAdapterLaunchInput,
    containerName: string,
    scope: string,
    mode: number,
  ): Promise<DockerVolumeLaunchMountPlan | undefined> {
    const mappings = this.volumeMappings;
    if (mappings === undefined) return undefined;
    const controlSocketHostDir = this.controlSocketHostDir;
    if (controlSocketHostDir === undefined) {
      throw createAdapterError(
        "adapter-unavailable",
        "Strict Docker volume mode has no configured control socket directory.",
      );
    }
    const mountArgsForIntent = (intent: RuntimeMountIntent): readonly string[] =>
      dockerVolumeMountArgs(resolveDockerVolumeMount(intent, mappings));
    const nonControlMounts = resolveDockerVolumeMounts({
      intents: collectMountIntents(input),
      mappings,
      allowedStoreRoots: this.allowedStoreRoots,
    });
    const controlSocketIntent: RuntimeMountIntent = {
      sourcePath: joinPath(controlSocketHostDir, scope),
      mountPath: "/run/sealant",
      readOnly: false,
      purpose: "launch-material",
    };
    const controlSocketMount = resolveDockerVolumeMount(controlSocketIntent, mappings);
    const controlSocketMountArgs = dockerVolumeMountArgs(controlSocketMount);

    // Resolve every mapping first, then validate caller-owned sources and Docker capabilities.
    // Creating the one adapter-owned directory is the final acquisition step.
    await assertDockerVolumeSourceDirectories(nonControlMounts);
    await this.assertDockerVolumeSupport();
    await this.assertDockerVolumesExist([...nonControlMounts, controlSocketMount]);
    // Retain deterministic control directories, including after partial preparation failures.
    // A retry can reuse the directory at any time; no Docker inspect can make online deletion safe.
    await prepareDockerControlDirectory({
      controlRoot: controlSocketHostDir,
      directoryName: scope,
      containerNamePrefix: this.containerNamePrefix,
      callerNamed: scope !== containerName,
      mode,
    });
    return { mountArgsForIntent, controlSocketMountArgs };
  }

  private async assertRuntimeConfigured(runtime: "runc" | "runsc"): Promise<void> {
    const catalog = await this.runtimeCatalogLoader();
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
  }

  private async resolveWorkspaceAuthKeyBase64(
    cloneAuth: Extract<WorkspaceCloneAuth, { type: "file-ref" }>,
  ): Promise<string | undefined> {
    const configuredPath = cloneAuth.path;

    if (configuredPath === undefined || configuredPath.length === 0) {
      return undefined;
    }

    let keyData: string;
    try {
      keyData = await readFile(configuredPath, "utf8");
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : `Could not read workspace clone key file: ${configuredPath}`;
      throw createAdapterError(
        "unsupported-access-mode",
        `Workspace clone key could not be read at '${configuredPath}': ${message}`,
      );
    }

    const trimmed = keyData.trim();
    if (trimmed.length === 0) {
      throw createAdapterError(
        "unsupported-access-mode",
        `Workspace clone key file is empty: ${configuredPath}`,
      );
    }

    return Buffer.from(`${trimmed}\n`, "utf8").toString("base64");
  }

  private resolveWorkspaceCloneAuth(
    input: RuntimeAdapterLaunchInput,
  ): WorkspaceCloneAuth | undefined {
    if (input.workspaceCloneAuth !== undefined && input.workspaceCloneAuth.type !== "none") {
      return input.workspaceCloneAuth;
    }

    // Mount and standby sources have nothing to clone, so clone auth does not apply.
    const source = input.blueprint.sources.workspace;
    if (source.kind !== "git") {
      return undefined;
    }
    const configuredPath = source.authRef;
    if (configuredPath === undefined || configuredPath.length === 0) {
      return undefined;
    }

    return {
      type: "file-ref",
      path: configuredPath,
    };
  }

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
  private resolveControlEndpoint(containerId: string, scope: string): string {
    if (this.controlSocketHostDir !== undefined) {
      return `unix://${joinPath(this.controlSocketHostDir, scope, "control.sock")}`;
    }
    return `docker-exec://${containerId}${CONTROL_SOCKET_CONTAINER_PATH}`;
  }

  private async inspectContainerState(containerId: string): Promise<{
    status: string;
    running: boolean;
    exitCode: number;
    error: string;
  }> {
    const result = await this.commandRunner("docker", [
      "inspect",
      "--format",
      "{{json .State}}",
      containerId,
    ]);

    const rawState = result.stdout.trim();
    if (rawState.length === 0) {
      throw createAdapterError(
        "adapter-unavailable",
        `Docker inspect did not return container state for '${containerId}'.`,
      );
    }

    let parsedState: unknown;
    try {
      parsedState = JSON.parse(rawState);
    } catch {
      throw createAdapterError(
        "adapter-unavailable",
        `Docker inspect returned unparseable state for '${containerId}'.`,
      );
    }

    const state = isRecord(parsedState) ? parsedState : {};
    const { Status: status, Running: running, ExitCode: exitCode, Error: error } = state;
    if (
      !isRecord(parsedState) ||
      typeof status !== "string" ||
      typeof running !== "boolean" ||
      typeof exitCode !== "number"
    ) {
      throw createAdapterError(
        "adapter-unavailable",
        `Docker inspect returned an unexpected state shape for '${containerId}'.`,
      );
    }

    return { status, running, exitCode, error: typeof error === "string" ? error : "" };
  }

  private async readContainerLogs(containerId: string): Promise<string | undefined> {
    try {
      const result = await this.commandRunner("docker", ["logs", "--tail", "200", containerId]);
      const logs = [result.stdout, result.stderr]
        .filter((chunk) => chunk.trim().length > 0)
        .join("\n")
        .trim();
      return logs.length === 0 ? undefined : logs;
    } catch {
      return undefined;
    }
  }

  private async assertContainerRunning(containerId: string, containerName: string): Promise<void> {
    const state = await this.inspectContainerState(containerId);
    if (!state.running) {
      const logs = await this.readContainerLogs(containerId);
      throw createAdapterError(
        "adapter-unavailable",
        `Docker container '${containerName}' exited immediately (status: ${state.status}, exitCode: ${state.exitCode}${
          state.error.length > 0 ? `, error: ${state.error}` : ""
        }).${logs === undefined ? "" : ` Logs:\n${logs}`}`,
      );
    }
  }

  /**
   * The grace the container was created to get on a planned stop, in seconds: its
   * `STOP_GRACE_LABEL`, else (a container created before the label) its StopTimeout; `undefined`
   * when neither is set or the container cannot be read.
   */
  private async containerStopGrace(containerId: string): Promise<number | undefined> {
    try {
      const result = await this.commandRunner("docker", [
        "inspect",
        "--format",
        `{{index .Config.Labels "${STOP_GRACE_LABEL}"}}|{{.Config.StopTimeout}}`,
        containerId,
      ]);
      const [label, stopTimeout] = result.stdout.trim().split("|");
      return positiveSeconds(label) ?? positiveSeconds(stopTimeout);
    } catch {
      return undefined;
    }
  }

  private async forceRemoveContainer(containerId: string): Promise<void> {
    await this.commandRunner("docker", ["rm", "-f", "-v", containerId]).catch(() => undefined);
  }

  private async removeContainerDefinitively(containerId: string): Promise<boolean> {
    try {
      await this.commandRunner("docker", ["rm", "-f", "-v", containerId]);
      return true;
    } catch (error) {
      if (isNoSuchContainerError(error)) return true;
      try {
        await this.inspectContainerState(containerId);
        return false;
      } catch (inspectError) {
        return isNoSuchContainerError(inspectError);
      }
    }
  }

  private async removeOwnedDockerService(provision: DockerServiceProvision): Promise<void> {
    if (provision.acquisition.adopted) return;
    const serviceGone = await this.removeContainerDefinitively(provision.acquisition.containerId);
    if (!serviceGone || !(await this.isContainerNameAbsent(provision.serviceName))) return;
    if (provision.createdNetworkId !== undefined) {
      // Docker refuses removal while endpoints remain attached. Never resolve a reusable name here.
      await this.leaveRegistryMirrorNetwork(provision.createdNetworkId);
      await this.commandRunner("docker", ["network", "rm", provision.createdNetworkId]);
    }
  }

  private async removeOwnedDockerServiceBestEffort(
    provision: DockerServiceProvision,
  ): Promise<void> {
    try {
      await this.removeOwnedDockerService(provision);
    } catch {
      return;
    }
  }

  /** What a launch that is not kept leaves, removed; best effort, the launch's failure stands. */
  private cleanupFailedLaunch(
    containerName: string,
    acquisition: DockerContainerAcquisition | undefined,
    dockerService: DockerServiceProvision | undefined,
    egressNetwork: string | undefined,
    proxyLaunched = false,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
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
            : await this.removeContainerDefinitively(acquisition.containerId);
        return removedOwnedContainer && (await this.isContainerNameAbsent(containerName));
      }).pipe(Effect.orElseSucceed(() => false));
      if (!containerGone) return;

      // Keep the launch error and retain shared or unknown resources. Control directories are
      // never deleted online, even after confirmed container removal: a retry can already be
      // using them.
      if (dockerService !== undefined) {
        yield* launchStep(() => this.removeOwnedDockerServiceBestEffort(dockerService)).pipe(
          Effect.ignore,
        );
      }
      // The run's own network, once no container of the run is on it: what a launch failing
      // after `ensureEgressNetwork` left. Best effort, like the sidecar; the stop of the run
      // removes it too.
      if (proxyLaunched) {
        // The proxy and its networks, which hold this run's subnets.
        const proxies = this.proxies;
        if (proxies !== undefined) yield* proxies.remove(containerName).pipe(Effect.ignore);
      } else if (egressNetwork !== undefined && this.egress !== undefined) {
        yield* this.removeEgressNetwork(this.egress, containerName, launchStep).pipe(Effect.ignore);
      }
    });
  }

  /**
   * The egress proxy topology rests on internal bridges with no host-side gateway address. Proved
   * once per worker (`probeIsolatedGatewaySupport`), never assumed: an engine that cannot make one
   * fails the launch, since the workspace would otherwise reach the host past its proxy.
   */
  private async assertIsolatedGatewaySupport(): Promise<void> {
    if (this.isolatedGatewayProved) return;
    const verdict = await probeIsolatedGatewaySupport({
      run: this.commandRunner,
      image: this.networkGuardImage,
    });
    if (!verdict.supported) {
      throw createAdapterError(
        "adapter-unavailable",
        `This Docker host cannot isolate a workspace behind an egress proxy: ${verdict.reason}`,
      );
    }
    this.isolatedGatewayProved = true;
  }

  /**
   * The `--network` arguments of a container its guard runs in. With per-workspace egress the
   * guard refuses each network's gateway, so the container is created with reverse-path filtering
   * off (`reversePathFilterOffArgs`) in the form this engine takes. An engine version that cannot
   * be read is taken as 27 or newer: an older engine ignores that form, where a newer one refuses
   * the other and fails the launch.
   */
  private async reversePathNetworkArgs(
    networks: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<string>> {
    if (this.egress === undefined) return networks.flatMap((network) => ["--network", network]);
    if (this.engineVersionRead === undefined) {
      const read = await this.commandRunner("docker", [
        "version",
        "--format",
        "{{.Server.Version}}",
      ]).catch(() => undefined);
      const version = read?.stdout.trim();
      if (version !== undefined && /^\d+\.\d+/.test(version)) this.engineVersionRead = version;
    }
    const version = this.engineVersionRead;
    return reversePathFilterOffArgs(
      networks,
      version === undefined || engineAtLeast(version, ENDPOINT_SYSCTLS_MIN_ENGINE),
    );
  }

  /** The egress proxies this adapter runs, for the worker's lease and revocation sweep. */
  public get egressProxies(): EgressProxyOrchestrator | undefined {
    return this.proxies;
  }

  /**
   * What every egress proxy on this host is told of it: the operator's private exceptions and the
   * host's own public addresses (listed, and detected when asked). Shared with the host-vm runtime,
   * whose proxies run on the same orchestrator.
   */
  public async egressHostPolicy(): Promise<{
    readonly operatorAllowedPrivateCidrs: readonly string[];
    readonly hostPublicIps: readonly string[];
  }> {
    const egress = this.egress;
    if (egress === undefined) {
      throw createAdapterError(
        "adapter-unavailable",
        "This Docker worker has no per-workspace egress, so it runs no egress proxy.",
      );
    }
    const detected = egress.policy.hostPublic.detect ? await this.detectedHostAddresses() : [];
    return {
      operatorAllowedPrivateCidrs: egress.policy.allowed.map(formatCidr),
      hostPublicIps: [...egress.policy.hostPublic.listed, ...detected].map(formatCidr),
    };
  }

  /** Wait until the Docker sidecar's daemon answers `docker info`, within the readiness timeout. */
  private async awaitDockerServiceReady(containerId: string, serviceName: string): Promise<void> {
    const deadline = Date.now() + this.readinessTimeoutMs;
    for (;;) {
      try {
        await this.commandRunner("docker", [
          "exec",
          containerId,
          "docker",
          "-H",
          "tcp://127.0.0.1:2375",
          "info",
        ]);
        return;
      } catch (error) {
        if (Date.now() > deadline) {
          const message = error instanceof Error ? error.message : "Docker daemon unavailable.";
          throw createAdapterError(
            "adapter-unavailable",
            `Workspace Docker service '${serviceName}' did not become ready: ${message}`,
          );
        }
        await delay(READINESS_POLL_INTERVAL_MS);
      }
    }
  }

  /**
   * Bring back the Docker sidecar `parkRetained` stopped, before a recovery starts the workspace
   * container (e2e 6): the container's daemon is configured for it (`DOCKER_HOST`), and a
   * recovery started without it never completes — sealantd counts the unreachable workspace
   * Docker daemon as a writer still there (`processes-remain`) on every FINAL. A stopped sidecar
   * is started again; one the park removed (created `--rm`) is created again while its network
   * says the workspace had one. Answers whether it started one (`false`: running already, or the
   * workspace runs no Docker service).
   */
  private async unparkDockerService(reference: string): Promise<boolean> {
    const serviceName = `${reference}-docker`;
    const service = await this.inspectContainerByName(serviceName);
    if (service?.running === true) {
      return false;
    }
    if (service !== undefined) {
      // A mirror container recreated since the park is no longer on the network.
      await this.joinRegistryMirrorNetwork(`${reference}-network`);
      await this.commandRunner("docker", ["start", service.id]);
      // A started container has a new network namespace, without the launch's routes.
      await Promise.all([
        this.guardNetworkForRecovery(service.id, serviceName),
        this.awaitDockerServiceReady(service.id, serviceName),
      ]);
      return true;
    }
    const hasNetwork = await this.commandRunner("docker", [
      "network",
      "inspect",
      `${reference}-network`,
    ]).then(
      () => true,
      () => false,
    );
    if (!hasNetwork) {
      return false;
    }
    await this.provisionDockerService(reference, (id, name) =>
      this.guardNetworkForRecovery(id, name),
    );
    return true;
  }

  /**
   * Run the workspace's Docker service on its own network. `guard` runs beside the daemon's
   * readiness wait, before the workspace container that drives the daemon exists: the service's
   * nested containers reach the network through the service's own namespace.
   *
   * `joins` is a network the service also joins under the `docker` alias (a proxy-backed
   * workspace's isolated network). It joins before the guard runs, so the guard reads it as one of
   * the service's own networks and leaves it open: joined after, its subnet would sit inside a
   * `prohibit` route, and Docker refuses to connect a network a route overlaps.
   */
  private async provisionDockerService(
    containerName: string,
    guard: (containerId: string, name: string) => Promise<void>,
    joins?: string,
  ): Promise<DockerServiceProvision> {
    const networkName = `${containerName}-network`;
    const serviceName = `${containerName}-docker`;
    const memory = await this.memoryLimits();
    let createdNetworkId: string | undefined;
    try {
      const result = await this.commandRunner("docker", ["network", "create", networkName]);
      createdNetworkId = result.stdout.trim() || undefined;
    } catch (error) {
      try {
        await this.commandRunner("docker", ["network", "inspect", networkName]);
      } catch {
        throw error;
      }
    }

    const args = [
      "run",
      "-d",
      "--privileged",
      "--name",
      serviceName,
      // Its guard refuses its network's gateway too: it answers that gateway's ARP or its pulls
      // stall (`reversePathFilterOffArgs`).
      ...(await this.reversePathNetworkArgs([networkName])),
      "--network-alias",
      "docker",
      "-e",
      "DOCKER_TLS_CERTDIR=",
      "--label",
      `sealant.workspace=${containerName}`,
      ...(this.memoryPolicy === undefined ? [] : dockerMemoryArgs(memory.service)),
      this.dockerServiceImage,
      "--tls=false",
      ...dockerdRegistryMirrorArgs(this.registryMirrors),
    ];
    if (this.autoRemove) {
      args.splice(2, 0, "--rm");
    }

    let acquisition: DockerContainerAcquisition | undefined;
    try {
      // Before the daemon starts, so its first pull already resolves the mirror.
      await this.joinRegistryMirrorNetwork(networkName);
      acquisition = await this.runOrAdoptContainer(args, serviceName);
      if (joins !== undefined) {
        await this.commandRunner("docker", [
          "network",
          "connect",
          "--alias",
          "docker",
          joins,
          acquisition.containerId,
        ]).catch((error: unknown) => {
          // An adopted service already joined it.
          if (
            !/already exists|already attached/i.test(
              error instanceof Error ? error.message : String(error),
            )
          ) {
            throw error;
          }
        });
      }
      await readyThenGuarded(
        this.awaitDockerServiceReady(acquisition.containerId, serviceName),
        guard(acquisition.containerId, serviceName),
      );
      return { networkName, serviceName, createdNetworkId, acquisition };
    } catch (error) {
      try {
        if (acquisition === undefined) {
          if (createdNetworkId !== undefined && (await this.isContainerNameAbsent(serviceName))) {
            await this.leaveRegistryMirrorNetwork(createdNetworkId);
            await this.commandRunner("docker", ["network", "rm", createdNetworkId]);
          }
        } else {
          await this.removeOwnedDockerService({
            networkName,
            serviceName,
            createdNetworkId,
            acquisition,
          });
        }
      } catch {
        // Cleanup is best effort. Keep the launch error and leak resources when Docker cannot prove
        // safe removal; replacing the original error would hide the failed acquisition.
      }
      throw error;
    }
  }

  /**
   * The network guard for one container (`networkGuardArgv`), run beside its readiness wait. The
   * guard image joins the namespace with `NET_ADMIN`, which the container itself never holds:
   * Docker grants a workspace no `NET_ADMIN`, so neither its root nor a per-person user can delete
   * a route, and the rootless Docker service's own containers (privileged ones included) run in
   * rootlesskit's namespace, below this one. A guard that fails throws.
   *
   * Without per-workspace egress it refuses the cloud metadata address only, and not at all for a
   * blueprint that opened it. With it, every private, metadata and host address `prohibitedEgress`
   * lists, less what the operator and the blueprint opened.
   */
  private async guardNetwork(
    containerId: string,
    name: string,
    cloudMetadataReachable: boolean,
  ): Promise<void> {
    if (this.egress === undefined) {
      if (cloudMetadataReachable) return;
      await this.runNetworkGuard(
        cloudMetadataGuardArgv(containerId, this.networkGuardImage),
        `Could not refuse the cloud metadata address in '${name}'`,
      );
      return;
    }
    const failure = `Could not refuse private addresses in '${name}'`;
    let script: string;
    try {
      script = await this.egressGuardScript(this.egress, containerId, cloudMetadataReachable);
    } catch (error) {
      throw createAdapterError(
        "adapter-unavailable",
        `${failure}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await this.runNetworkGuard(
      networkGuardArgv(containerId, this.networkGuardImage, script),
      failure,
    );
  }

  private async runNetworkGuard(argv: Array<string>, failure: string): Promise<void> {
    try {
      await this.commandRunner("docker", argv, { timeoutMs: NETWORK_GUARD_TIMEOUT_MS });
    } catch (error) {
      const timedOut =
        typeof error === "object" && error !== null && "killed" in error && error.killed === true;
      const message = timedOut
        ? `the guard did not finish within ${String(NETWORK_GUARD_TIMEOUT_MS / 1000)} s`
        : error instanceof Error
          ? error.message
          : String(error);
      throw createAdapterError(
        "adapter-unavailable",
        `${failure} with the guard image '${this.networkGuardImage}': ${message}. ${NETWORK_GUARD_REMEDY}`,
      );
    }
  }

  /**
   * The extended guard's script for one running container: read its own networks (never covered)
   * and their gateways (always refused), Docker's namespace DNS servers (forwarded from inside this
   * namespace, so they stay open) and the host's public addresses, then `prohibitedEgress`. Anything
   * that cannot be read throws: the guard fails closed rather than run with a hole or without a
   * block. The launch measured the DNS servers and the host before the container started
   * (`prepareEgressFacts`), so this normally reads them from the cache.
   */
  private async egressGuardScript(
    egress: DockerWorkspaceEgressOptions,
    containerId: string,
    cloudMetadataReachable: boolean,
  ): Promise<string> {
    const inspected = await this.commandRunner("docker", [
      "inspect",
      "--format",
      "{{json .NetworkSettings.Networks}}",
      containerId,
    ]);
    const networks = attachedNetworks(inspected.stdout);
    const measureOn = networks.names.find((network) => network !== "bridge" && network !== "host");
    if (measureOn === undefined) {
      throw new Error("the container is on no user-defined network to measure its DNS servers on");
    }
    const facts = await this.prepareEgressFacts(egress, measureOn, cloudMetadataReachable);
    return prohibitRouteScript(
      prohibitedEgress({
        allowed: egress.policy.allowed,
        hostPublic: facts.hostPublic,
        ownSubnets: networks.subnets,
        gateways: networks.gateways,
        dnsServers: facts.dnsServers,
        cloudMetadata: cloudMetadataReachable,
      }),
    );
  }

  /**
   * What the guard needs to know beyond the container itself, measured on `network`: Docker's
   * namespace DNS servers and the host's public addresses. Throws, before anything starts when a
   * launch calls it first, on a DNS server that is a metadata address the workspace did not open:
   * Docker would forward its lookups there from inside the workspace, and a route cannot open port
   * 53 alone.
   */
  private async prepareEgressFacts(
    egress: DockerWorkspaceEgressOptions,
    network: string,
    cloudMetadataReachable: boolean,
  ): Promise<{
    readonly dnsServers: ReadonlyArray<Cidr>;
    readonly hostPublic: ReadonlyArray<Cidr>;
  }> {
    const [dnsServers, detected] = await Promise.all([
      this.namespaceDnsServers(network),
      egress.policy.hostPublic.detect ? this.detectedHostAddresses() : Promise.resolve([]),
    ]);
    const metadataServer = cloudMetadataReachable ? undefined : metadataDnsServer(dnsServers);
    if (metadataServer !== undefined) {
      throw createAdapterError(
        "adapter-unavailable",
        `Docker's DNS on this host forwards workspace lookups to ${formatCidr(metadataServer)}, a cloud metadata address, from inside the workspace. A workspace cannot reach it without reaching the metadata service. Set a resolver that is not a metadata address in the Docker daemon's configuration ("dns" in /etc/docker/daemon.json, such as the VPC resolver's other address or a public resolver) and restart Docker.`,
      );
    }
    return { dnsServers, hostPublic: [...egress.policy.hostPublic.listed, ...detected] };
  }

  /**
   * The resolvers Docker's embedded DNS forwards to from a container's own namespace, read from a
   * fresh container's Docker-written `resolv.conf` on `network` (never a workspace's own copy, which
   * its root can edit). They follow the Docker host's resolver settings, so one reading serves
   * every network for a minute. A `resolv.conf` without Docker's `# ExtServers:` line (an engine
   * older than 25) throws: which resolvers to keep open cannot be told.
   */
  private async namespaceDnsServers(network: string): Promise<ReadonlyArray<Cidr>> {
    const cached = this.dnsServersRead;
    if (cached !== undefined && Date.now() - cached.at < EGRESS_FACTS_TTL_MS) return cached.servers;
    const result = await this.commandRunner(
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
        this.networkGuardImage,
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
    this.dnsServersRead = { at: Date.now(), servers };
    return servers;
  }

  /**
   * The command `image` runs, put behind the network gate (`networkGateArgs`): the launch's
   * `--entrypoint` and the arguments after the image.
   */
  private async gatedCommand(
    image: string,
    gateArgs: typeof networkGateArgs = networkGateArgs,
  ): Promise<ReturnType<typeof networkGateArgs>> {
    const inspect = () =>
      this.commandRunner("docker", [
        "image",
        "inspect",
        "--format",
        "{{json .Config.Entrypoint}}\t{{json .Config.Cmd}}",
        image,
      ]);
    let inspected: DockerCommandResult;
    try {
      try {
        inspected = await inspect();
      } catch (error) {
        // Not on this host yet (a cold host, or pruned since it was built): `docker run` would
        // pull it, so pull it here first and read it again.
        if (!isNoSuchImageError(error)) throw error;
        await this.commandRunner("docker", ["pull", "-q", image]);
        inspected = await inspect();
      }
      return gateArgs(imageCommand(inspected.stdout));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw createAdapterError(
        "adapter-unavailable",
        `Could not read the command of the workspace image '${image}' to start it behind the network gate: ${message}`,
      );
    }
  }

  /** Let a gated workspace's own command start: its guard's routes are in. */
  private async releaseNetworkGate(containerId: string): Promise<void> {
    await this.commandRunner("docker", [
      "exec",
      containerId,
      "sh",
      "-c",
      `: > ${NETWORK_GATE_MARKER}`,
    ]);
  }

  /** The public addresses on the Docker host's own interfaces (`SEALANT_HOST_PUBLIC_IPS=auto`). */
  private async detectedHostAddresses(): Promise<ReadonlyArray<Cidr>> {
    const cached = this.hostAddressesRead;
    if (cached !== undefined && Date.now() - cached.at < EGRESS_FACTS_TTL_MS) {
      return cached.addresses;
    }
    const result = await this.commandRunner(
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
        this.networkGuardImage,
        "-o",
        "addr",
        "show",
        "scope",
        "global",
      ],
      { timeoutMs: NETWORK_GUARD_TIMEOUT_MS },
    );
    const addresses = publicHostAddresses(result.stdout);
    this.hostAddressesRead = { at: Date.now(), addresses };
    return addresses;
  }

  /**
   * The workspace's own egress network, on the subnet sealant holds for it: created when missing,
   * found when a launch of the same run (or a retained container) already has it. Configured
   * mirrors join it before the workspace runs, so its first install already resolves them.
   */
  private ensureEgressNetwork(
    egress: DockerWorkspaceEgressOptions,
    containerName: string,
    step: <A>(work: () => Promise<A>) => Effect.Effect<A, RuntimeAdapterError>,
  ): Effect.Effect<string, RuntimeAdapterError> {
    return Effect.gen({ self: this }, function* () {
      const name = workspaceEgressNetworkName(containerName);
      const found = yield* step(() => this.lookupNetwork(name));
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
            this.commandRunner("docker", [
              ...workspaceEgressNetworkCreateArgv(name, subnet, containerName),
            ]),
          ),
        );
        // A concurrent launch of the same run may have made it first.
        if (
          Result.isFailure(created) &&
          (yield* step(() => this.lookupNetwork(name))) === "absent"
        ) {
          yield* Effect.ignore(egress.subnets.release(name));
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `Could not create the egress network '${name}' on ${subnet}: ${created.failure.message}`,
            ),
          );
        }
      }
      yield* step(() => this.joinWorkspaceMirrors(egress, name));
      return name;
    });
  }

  /**
   * Connect each workspace mirror container to a workspace's egress network under its host names.
   * Best effort: a mirror that is missing, stopped or already joined changes nothing, and a
   * workspace that cannot reach a mirror falls back to the upstream registry.
   */
  private async joinWorkspaceMirrors(
    egress: DockerWorkspaceEgressOptions,
    network: string,
  ): Promise<void> {
    for (const mirror of egress.mirrors ?? []) {
      await this.commandRunner("docker", [...mirrorConnectArgv(network, mirror)]).catch(
        () => undefined,
      );
    }
  }

  /**
   * Before a retained container starts again: its egress network back, when something removed it
   * (the container is reattached on the same subnet), and the mirrors on it again (one recreated
   * since the park is not).
   */
  private restoreEgressNetwork(
    egress: DockerWorkspaceEgressOptions,
    reference: string,
    containerId: string,
  ): Effect.Effect<void, RuntimeAdapterError> {
    return Effect.gen({ self: this }, function* () {
      const name = workspaceEgressNetworkName(reference);
      const found = yield* dockerCall(() => this.lookupNetwork(name));
      if (found === "unknown") {
        return yield* adapterFail(
          createAdapterError(
            "adapter-unavailable",
            `Whether the egress network '${name}' of '${reference}' exists could not be told.`,
          ),
        );
      }
      if (found !== "absent") {
        yield* dockerCall(() => this.joinWorkspaceMirrors(egress, name));
        // The container must be on this network, not on one of the same name since removed.
        const inspected = yield* dockerCall(() =>
          this.commandRunner("docker", [
            "inspect",
            "--format",
            "{{json .NetworkSettings.Networks}}",
            containerId,
          ]),
        );
        if (attachedNetworks(inspected.stdout).ids[name] === found.id) return;
      } else {
        yield* this.ensureEgressNetwork(egress, reference, dockerCall);
      }
      // The stopped container names another network's id: drop that endpoint, join anew.
      yield* dockerCall(async () => {
        await this.commandRunner("docker", [
          "network",
          "disconnect",
          "--force",
          name,
          containerId,
        ]).catch(() => undefined);
        await this.commandRunner("docker", ["network", "connect", name, containerId]);
      });
    });
  }

  /** Whether a container was launched behind its own egress proxy (`EGRESS_PROXY_BACKED_LABEL`). */
  private async isProxyBacked(containerId: string): Promise<boolean> {
    const result = await this.commandRunner("docker", [
      "inspect",
      "--format",
      `{{index .Config.Labels "${EGRESS_PROXY_BACKED_LABEL}"}}`,
      containerId,
    ]);
    return result.stdout.trim() === "true";
  }

  /**
   * Before a retained proxy-backed container starts again: its isolated network back when
   * something removed it, and the container on it (not on one of the same name since removed).
   */
  private restoreIsolatedNetwork(
    reference: string,
    containerId: string,
  ): Effect.Effect<void, RuntimeAdapterError> {
    const proxies = this.proxies;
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
      .pipe(Effect.andThen(dockerCall(() => this.reattachIsolatedNetwork(reference, containerId))));
  }

  /** The stopped container back on its isolated network, once the network is prepared. */
  private async reattachIsolatedNetwork(reference: string, containerId: string): Promise<void> {
    const name = isolatedNetworkName(reference);
    const found = await this.lookupNetwork(name);
    if (found === "unknown" || found === "absent") {
      throw createAdapterError(
        "adapter-unavailable",
        `The isolated network '${name}' of '${reference}' could not be found after it was prepared.`,
      );
    }
    const inspected = await this.commandRunner("docker", [
      "inspect",
      "--format",
      "{{json .NetworkSettings.Networks}}",
      containerId,
    ]);
    if (attachedNetworks(inspected.stdout).ids[name] === found.id) return;
    await this.commandRunner("docker", [
      "network",
      "disconnect",
      "--force",
      name,
      containerId,
    ]).catch(() => undefined);
    await this.commandRunner("docker", ["network", "connect", name, containerId]);
  }

  /**
   * Remove a workspace's egress network once its container is gone, then release its subnet. Every
   * container still attached (the mirrors) is disconnected first: Docker refuses to remove a
   * network with an endpoint on it. A network whose presence cannot be told, or that the daemon
   * will not remove, fails the call and keeps the subnet held, so nothing is reused under it.
   */
  private removeEgressNetwork(
    egress: DockerWorkspaceEgressOptions,
    reference: string,
    step: <A>(work: () => Promise<A>) => Effect.Effect<A, RuntimeAdapterError>,
  ): Effect.Effect<void, RuntimeAdapterError> {
    return step(() => this.dropEgressNetwork(reference)).pipe(
      Effect.andThen(
        egress.subnets
          .release(workspaceEgressNetworkName(reference))
          .pipe(Effect.mapError(runtimeAdapterError)),
      ),
    );
  }

  /** The workspace's egress network gone from Docker: its subnet is released by the caller. */
  private async dropEgressNetwork(reference: string): Promise<void> {
    const name = workspaceEgressNetworkName(reference);
    const found = await this.lookupNetwork(name);
    if (found === "unknown") {
      throw createAdapterError(
        "adapter-unavailable",
        `Workspace container '${reference}' was removed, but whether its egress network '${name}' remains could not be told.`,
      );
    }
    if (found !== "absent") {
      const attached = await this.commandRunner("docker", [
        "network",
        "inspect",
        "--format",
        "{{range .Containers}}{{.Name}}\n{{end}}",
        found.id,
      ]).then(
        (result) =>
          result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        () => [],
      );
      for (const container of attached) {
        await this.commandRunner("docker", [
          "network",
          "disconnect",
          "--force",
          found.id,
          container,
        ]).catch(() => undefined);
      }
      await this.removeNetworkDefinitively(found.id, name);
    }
  }

  /**
   * The memory limits a launch runs with (`memory`): the policy, with `auto` resolved against the
   * Docker host's memory. The host is read once; a read that fails runs this launch with no limit
   * for an `auto` setting, says so in the log, and is tried again by the next launch.
   */
  public async memoryLimits(): Promise<DockerMemoryLimits> {
    const policy = this.memoryPolicy;
    if (policy === undefined) return { workspace: undefined, service: undefined };
    if (this.memoryLimitsResolved !== undefined) return this.memoryLimitsResolved;
    if (!dockerMemoryPolicyNeedsHost(policy)) {
      this.memoryLimitsResolved = resolveDockerMemoryLimits(policy, undefined);
      return this.memoryLimitsResolved;
    }
    const hostBytes = await this.commandRunner("docker", [
      "info",
      "--format",
      "{{json .MemTotal}}",
    ]).then(
      (result) => parseDockerHostMemory(result.stdout) ?? result.stdout.trim(),
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    if (typeof hostBytes === "string") {
      console.warn("Docker host memory could not be read; auto memory limits wait for it", {
        answer: hostBytes,
      });
      return resolveDockerMemoryLimits(policy, undefined);
    }
    this.memoryLimitsResolved = resolveDockerMemoryLimits(policy, hostBytes);
    return this.memoryLimitsResolved;
  }

  /**
   * Make the guard image local before any launch needs it: the worker calls this at startup, so a
   * Docker host that cannot pull it says so in the worker's log, not at the first session. Throws,
   * with the remedy, when the image is neither local nor pullable.
   */
  public async prepareNetworkGuard(): Promise<{
    readonly image: string;
    readonly pulled: boolean;
  }> {
    const image = this.networkGuardImage;
    const present = await this.commandRunner("docker", [
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      image,
    ]).then(
      () => true,
      () => false,
    );
    if (present) return { image, pulled: false };
    try {
      await this.commandRunner("docker", ["pull", "-q", image], {
        timeoutMs: NETWORK_GUARD_PULL_TIMEOUT_MS,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw createAdapterError(
        "adapter-unavailable",
        `The cloud metadata guard image '${image}' could not be pulled: ${message}. Every Docker launch that does not opt in fails until it can. ${NETWORK_GUARD_REMEDY}`,
      );
    }
    return { image, pulled: true };
  }

  /**
   * The guard for a recovery's start, as for a launch that left the metadata address closed (the
   * blueprint is not known here). A recovered container runs no harness and admits no work, so a
   * guard that fails leaves the save to go on rather than lose the work it holds.
   */
  private async guardNetworkForRecovery(containerId: string, name: string): Promise<void> {
    // Behind the gate, a guard that fails keeps it shut: the error goes up and the recovery
    // ends with the container halted, never running unguarded.
    if (this.egress !== undefined) {
      await this.guardNetwork(containerId, name, false);
      return;
    }
    await this.guardNetwork(containerId, name, false).catch((error: unknown) => {
      const guard = this.egress === undefined ? "Cloud metadata guard" : "Egress guard";
      console.warn(`${guard} failed on a recovery start; the container runs without it`, {
        container: name,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * A network by name: its id, `absent` (Docker knows none by that name, or answered the
   * inspection with none), or `unknown` (the daemon failed to say). Unknown is never taken for
   * absent.
   */
  private async lookupNetwork(name: string): Promise<{ id: string } | "absent" | "unknown"> {
    try {
      const result = await this.commandRunner("docker", [
        "network",
        "inspect",
        "--format",
        "{{.Id}}",
        name,
      ]);
      const id = result.stdout.trim();
      return id.length === 0 ? "absent" : { id };
    } catch (error) {
      return isNoSuchNetworkError(error) ? "absent" : "unknown";
    }
  }

  /**
   * `docker network rm`: a network Docker no longer knows counts as removed; any other failure
   * surfaces, so a network the daemon still has (an endpoint still attached) is never left behind
   * a stop reported done.
   */
  /**
   * Connect the registry mirror container to a workspace's Docker service network, under each
   * mirror's host name, so the daemon on that network resolves its mirrors. Best effort: a mirror
   * container that is missing, or already on the network, changes nothing, and a daemon that
   * cannot reach its mirror pulls from Docker Hub.
   */
  private async joinRegistryMirrorNetwork(network: string): Promise<void> {
    if (this.registryMirrorContainer === undefined) return;
    try {
      await this.commandRunner("docker", [
        "network",
        "connect",
        ...registryMirrorHostNames(this.registryMirrors).flatMap((host) => ["--alias", host]),
        network,
        this.registryMirrorContainer,
      ]);
    } catch {
      return;
    }
  }

  /**
   * Disconnect the registry mirror container from a network about to be removed: Docker refuses to
   * remove a network with an endpoint still attached. Best effort: a container that is not on the
   * network, or not there at all, leaves the removal to say what Docker answered.
   */
  private async leaveRegistryMirrorNetwork(network: string): Promise<void> {
    if (this.registryMirrorContainer === undefined) return;
    try {
      await this.commandRunner("docker", [
        "network",
        "disconnect",
        "--force",
        network,
        this.registryMirrorContainer,
      ]);
    } catch {
      return;
    }
  }

  private async removeNetworkDefinitively(networkId: string, name: string): Promise<void> {
    await this.leaveRegistryMirrorNetwork(networkId);
    try {
      await this.commandRunner("docker", ["network", "rm", networkId]);
    } catch (error) {
      if (isNoSuchNetworkError(error)) return;
      const message = error instanceof Error ? error.message : "Unknown docker network rm error.";
      throw createAdapterError(
        "adapter-unavailable",
        `Failed to remove the network '${name}' of a removed workspace container: ${message}`,
      );
    }
  }

  private async inspectContainerByName(
    containerName: string,
  ): Promise<{ id: string; running: boolean } | undefined> {
    try {
      const result = await this.commandRunner("docker", [
        "inspect",
        "--format",
        "{{.Id}}\t{{.State.Running}}",
        containerName,
      ]);
      const [id, running] = result.stdout.trim().split("\t");
      if (id === undefined || id.length === 0 || (running !== "true" && running !== "false")) {
        return undefined;
      }
      return { id, running: running === "true" };
    } catch {
      return undefined;
    }
  }

  /**
   * `docker run` the container, or ADOPT an existing one bearing the same (deterministic, per-run)
   * name. A redelivered / reaper-republished / concurrent launch of the same run hits a `--name`
   * conflict; rather than spawn a duplicate — or fail and trip cleanup that clobbers the good runtime
   * row — we adopt the live container, or clear a dead one and retry the run exactly once. This makes
   * launch idempotent per run (#4) and is the safety net that lets Stage 2's reaper republish freely.
   */
  private async runOrAdoptContainer(
    args: Array<string>,
    containerName: string,
    options: {
      /**
       * Never remove a stopped same-name container: throw `DockerEndedContainerFound` instead (a
       * capture workspace, whose ended container's disk may hold the only copy of work).
       */
      readonly keepEnded?: boolean;
    } = {},
  ): Promise<DockerContainerAcquisition> {
    const runOnce = async (): Promise<DockerContainerAcquisition> => {
      const result = await this.commandRunner("docker", args);
      const containerId = result.stdout.trim();
      if (containerId.length === 0) {
        throw createAdapterError(
          "adapter-unavailable",
          "Docker run did not return a container id.",
        );
      }
      return { containerId, adopted: false };
    };
    try {
      return await runOnce();
    } catch (error) {
      // The most likely cause is a `--name` conflict from a prior launch of this run. If a container
      // with that name exists, adopt it (live) or clear it and retry once (dead). Otherwise re-raise.
      const existing = await this.inspectContainerByName(containerName);
      if (existing === undefined) {
        throw error;
      }
      if (existing.running) {
        return { containerId: existing.id, adopted: true };
      }
      if (options.keepEnded === true) {
        throw new DockerEndedContainerFound(existing.id, containerName);
      }
      await this.forceRemoveContainer(existing.id);
      return runOnce();
    }
  }

  /**
   * Write connected-account credential files into the running container (design doc §6). Content
   * is piped over stdin to `base64 -d` inside the container, so the secret bytes never appear in
   * argv, image layers, or `docker inspect`; `umask 077` + `chmod` keep them owner-only. The launch
   * owner removes a container created by this attempt after failure, but preserves an adopted
   * container because another successful launch may already own it.
   */
  private async writeCredentialFiles(
    containerId: string,
    containerName: string,
    credentialFiles: readonly CredentialFileInjection[],
  ): Promise<void> {
    for (const file of credentialFiles) {
      try {
        const script = buildCredentialFileWriteScript(file);
        await this.commandRunner("docker", ["exec", "-i", containerId, "sh", "-c", script], {
          input: file.contentBase64,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown credential write error.";
        throw createAdapterError(
          "credential-file-injection-failed",
          `Failed to write credential file '${file.path}' into workspace container '${containerName}': ${message}`,
        );
      }
    }
  }

  private async canConnectToControlSocket(socketPath: string): Promise<boolean> {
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
  }

  /**
   * True once the daemon control socket is accepting. Strict volume mode proves a connection, so a
   * stale socket inode cannot report readiness; legacy bind mode retains its historical stat probe.
   */
  private async isControlSocketAccepting(containerId: string, scope: string): Promise<boolean> {
    if (this.controlSocketHostDir !== undefined) {
      const socketPath = joinPath(this.controlSocketHostDir, scope, "control.sock");
      if (this.volumeMappings !== undefined) {
        return this.canConnectToControlSocket(socketPath);
      }
      try {
        const stats = await stat(socketPath);
        return stats.isSocket();
      } catch {
        return false;
      }
    }
    try {
      await this.commandRunner("docker", [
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
  }

  /**
   * Block until the workspace's control socket is accepting — the HONEST readiness signal. `sealantd`
   * binds the socket only after `rm -rf` + `git clone` + runtime-health, so "container running"
   * precedes "socket accepting" by (mostly) the clone duration. Polls within a bounded budget; fails
   * fast if the container exits during boot (e.g. clone failure -> daemon exit 1). The launch owner
   * removes only a container it created; an adopted live container is left intact for retry safety.
   */
  private async awaitControlSocketReady(
    containerId: string,
    containerName: string,
    /** The container's control scope, where its `control.sock` is. */
    scope: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + this.readinessTimeoutMs;
    for (;;) {
      if (signal?.aborted === true) {
        throw createAdapterError("adapter-unavailable", "The readiness wait was abandoned.");
      }
      if (await this.isControlSocketAccepting(containerId, scope)) {
        return;
      }

      const state = await this.inspectContainerState(containerId).catch(() => undefined);
      if (state !== undefined && !state.running) {
        const logs = await this.readContainerLogs(containerId);
        throw createAdapterError(
          "adapter-unavailable",
          `Workspace container '${containerName}' exited during boot before its control socket was ready (status: ${state.status}, exitCode: ${state.exitCode}).${
            logs === undefined ? "" : ` Logs:\n${logs}`
          }`,
        );
      }

      if (Date.now() > deadline) {
        const logs = await this.readContainerLogs(containerId);
        throw createAdapterError(
          "adapter-unavailable",
          `Workspace container '${containerName}' control socket did not become ready within ${this.readinessTimeoutMs}ms.${
            logs === undefined ? "" : ` Logs:\n${logs}`
          }`,
        );
      }

      await delay(READINESS_POLL_INTERVAL_MS);
    }
  }

  public supports(input: RuntimeAdapterSupportInput): RuntimeAdapterSupport {
    // SSH access needs no key material here: the gateway reaches the workspace over the daemon
    // control socket (gateway-spec §2), and client keys are authorized against the control plane.
    const parsed = parseRuntimeAdapterSupportInput(input);
    return supportForInput(parsed, this.egress !== undefined, this.proxies !== undefined);
  }

  /**
   * Liveness of one launched container (`docker inspect`). `exited`/`dead` is an exit and
   * carries the exit code plus a log tail (the container is about to be removed, so this is the
   * post-mortem); a container the daemon no longer knows — or is removing — is `missing`; every
   * other state (running, paused, restarting) is `running`.
   */
  public readonly inspect = (
    input: RuntimeAdapterInspectInput,
  ): Effect.Effect<RuntimeAdapterInspectResult, RuntimeAdapterError> =>
    dockerCall(() => this.inspectExecutor(input));

  private async inspectExecutor(
    input: RuntimeAdapterInspectInput,
  ): Promise<RuntimeAdapterInspectResult> {
    const containerId = input.resourceId;
    let state: Awaited<ReturnType<DockerRuntimeAdapter["inspectContainerState"]>>;
    try {
      state = await this.inspectContainerState(containerId);
    } catch (error) {
      if (isNoSuchContainerError(error)) return { state: "missing" };
      throw error;
    }
    if (state.status === "removing") return { state: "missing" };
    if (state.status !== "exited" && state.status !== "dead") {
      return { state: "running", platformState: state.status };
    }
    const logs = await this.readContainerLogs(containerId);
    return {
      state: "exited",
      exitCode: state.exitCode,
      detail: `status: ${state.status}, exitCode: ${state.exitCode}${
        state.error.length > 0 ? `, error: ${state.error}` : ""
      }${logs === undefined ? "" : `\nLogs:\n${logs}`}`,
    };
  }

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
  public readonly recover = (
    input: RuntimeAdapterRecoverInput,
  ): Effect.Effect<RuntimeAdapterRecoverResult, RuntimeAdapterError> => {
    return Effect.gen({ self: this }, function* () {
      const prepared = yield* dockerCall(() => this.prepareRecovery(input));
      if (prepared.kind === "answered") return prepared.result;
      const { reference } = prepared;
      const egress = this.egress;
      if (egress !== undefined && reference !== undefined) {
        if (yield* dockerCall(() => this.isProxyBacked(input.resourceId))) {
          // Back on its isolated network, with its proxy left parked: nothing of a recovery
          // needs the network, and nothing it runs reaches out.
          yield* this.restoreIsolatedNetwork(reference, input.resourceId);
        } else {
          yield* this.restoreEgressNetwork(egress, reference, input.resourceId);
        }
      }
      return yield* dockerCall(() => this.startRecovery(input, reference));
    });
  };

  /** A recovery's first reads: what answers it at once, or the container's name to start it by. */
  private async prepareRecovery(
    input: RuntimeAdapterRecoverInput,
  ): Promise<
    | { readonly kind: "answered"; readonly result: RuntimeAdapterRecoverResult }
    | { readonly kind: "start"; readonly reference: string | undefined }
  > {
    let state: Awaited<ReturnType<DockerRuntimeAdapter["inspectContainerState"]>>;
    try {
      state = await this.inspectContainerState(input.resourceId);
    } catch (error) {
      if (isNoSuchContainerError(error))
        return { kind: "answered", result: { outcome: "missing" } };
      throw error;
    }
    if (state.status === "removing") return { kind: "answered", result: { outcome: "missing" } };
    if (state.running) return { kind: "answered", result: { outcome: "running" } };
    // A kept container starts with the environment it was created with, so the recovery boot is
    // asked for by a marker in its own filesystem (sealantd reads `/.sealantd-recovery`): no
    // lifecycle step, no dotfiles, no harness, admission closed, its own staging resumed.
    await this.writeRecoveryMarker(input.resourceId);
    return {
      kind: "start",
      reference: input.reference ?? (await this.containerName(input.resourceId)),
    };
  }

  /**
   * Its Docker sidecar first, when the park stopped it: without it the recovery's FINAL never
   * completes. A recovery that fails to start parks it again (the next attempt unparks it).
   */
  private async startRecovery(
    input: RuntimeAdapterRecoverInput,
    reference: string | undefined,
  ): Promise<RuntimeAdapterRecoverResult> {
    const unparked = reference === undefined ? false : await this.unparkDockerService(reference);
    try {
      await this.commandRunner("docker", ["start", input.resourceId]);
      await Promise.all([
        // A container launched behind the network gate waits at it again on every start: released
        // once its guard has run (or failed, which a recovery tolerates so the save goes on).
        this.guardNetworkForRecovery(input.resourceId, input.reference ?? input.resourceId).then(
          () => (this.egress === undefined ? undefined : this.releaseNetworkGate(input.resourceId)),
        ),
        this.verifyRunning
          ? this.awaitControlSocketReady(
              input.resourceId,
              input.reference ?? input.resourceId,
              (await this.controlScopeOf(input.resourceId)) ?? input.reference ?? input.resourceId,
            )
          : undefined,
      ]);
    } catch (error) {
      // A gated container whose guard failed is still at its gate: halt it, so it neither runs
      // unguarded nor reads as running to the next recovery attempt. Its disk is kept.
      if (this.egress !== undefined) {
        await this.commandRunner("docker", ["kill", input.resourceId]).catch(() => undefined);
      }
      if (unparked) {
        await this.parkExecutor({
          resourceId: input.resourceId,
          ...(reference === undefined ? {} : { reference }),
        }).catch(() => undefined);
      }
      // The recovery boot found nothing to save (it never materialized): said as such, the one
      // exit that is not a failure to recover. Any other exit (75: not saved) stays a failure.
      const ended = await this.inspectContainerState(input.resourceId).catch(() => undefined);
      if (
        ended !== undefined &&
        !ended.running &&
        ended.exitCode === SEALANTD_EXIT_NOTHING_TO_SAVE
      ) {
        return {
          outcome: "nothing-to-save",
          detail: nothingToSaveDetail(error instanceof Error ? error.message : String(error)),
        };
      }
      throw error;
    }
    return { outcome: "restarted" };
  }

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
  public readonly parkRetained = (
    input: RuntimeAdapterParkInput,
  ): Effect.Effect<RuntimeAdapterParkResult, RuntimeAdapterError> =>
    dockerCall(() => this.parkExecutor(input));

  private async parkExecutor(input: RuntimeAdapterParkInput): Promise<RuntimeAdapterParkResult> {
    const container = await this.inspectContainerState(input.resourceId).catch(() => undefined);
    if (container === undefined || container.running) {
      // Gone (nothing to park beside it), unreadable, or running again (recovered): left alone.
      return { stopped: [] };
    }
    const reference = input.reference ?? (await this.containerName(input.resourceId));
    if (reference === undefined) {
      return { stopped: [] };
    }
    const stopped: string[] = [];
    const service = await this.inspectContainerByName(`${reference}-docker`);
    if (service !== undefined && service.running) {
      await this.commandRunner("docker", ["stop", "-t", "10", service.id]);
      stopped.push(`${reference}-docker`);
    }
    // Its egress proxy too: a recovery runs without it (the workspace's work ships over the
    // control directory's sockets, not the network), and its container and networks are kept.
    if (this.proxies !== undefined && (await this.proxies.park(reference))) {
      stopped.push(`${reference}-proxy`);
    }
    return { stopped };
  }

  /**
   * The container a launch of `runId` created: every launch of a run names its container
   * `<prefix>-<run>` (`buildContainerName`), so a worker lost between `docker run` and recording
   * the container still leaves it findable. `undefined` only when Docker says no such container.
   */
  public readonly locate = (input: {
    readonly runId: string;
  }): Effect.Effect<RuntimeLaunchIdentity | undefined, RuntimeAdapterError> =>
    dockerCall(() => this.locateExecutor(input));

  private async locateExecutor(input: {
    readonly runId: string;
  }): Promise<RuntimeLaunchIdentity | undefined> {
    const containerName = `${this.containerNamePrefix}-${normalizeContainerToken(input.runId) || "run"}`;
    let id: string;
    try {
      const result = await this.commandRunner("docker", [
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
      this.controlSocketHostDir === undefined
        ? undefined
        : ((await this.controlScopeOf(id)) ?? containerName);
    return {
      adapter: this.id,
      resourceId: id,
      reference: containerName,
      endpoint: this.resolveControlEndpoint(id, scope ?? containerName),
      ...(scope === undefined ? {} : { controlScope: scope }),
    };
  }

  /** The container's name (without Docker's leading `/`), or undefined when it cannot be read. */
  private async containerName(containerId: string): Promise<string | undefined> {
    try {
      const result = await this.commandRunner("docker", [
        "inspect",
        "--format",
        "{{.Name}}",
        containerId,
      ]);
      const name = result.stdout.trim().replace(/^\//, "");
      return name.length === 0 ? undefined : name;
    } catch {
      return undefined;
    }
  }

  /** Whether the container is gone within `timeoutMs` (another removal of it finishing). */
  private async awaitContainerGone(containerId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        await this.inspectContainerState(containerId);
      } catch (error) {
        if (isNoSuchContainerError(error)) return true;
        return false;
      }
      if (Date.now() >= deadline) return false;
      await delay(CONCURRENT_REMOVAL_POLL_MS);
    }
  }

  /** `docker cp` sealantd's recovery marker into the (stopped) container's root. */
  private async writeRecoveryMarker(containerId: string): Promise<void> {
    const directory = await mkdtemp(joinPath(tmpdir(), "sealant-recovery-"));
    try {
      const marker = joinPath(directory, RECOVERY_MARKER_NAME);
      await writeFile(marker, "recovery\n", { encoding: "utf8", mode: 0o644 });
      await this.commandRunner("docker", ["cp", marker, `${containerId}:/${RECOVERY_MARKER_NAME}`]);
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Container exits as the daemon announces them: one long-lived `docker events` stream filtered
   * to container `die`, restricted to this adapter's name prefix (and to `resourceIds` when
   * given), reconnected with backoff when it drops (a daemon restart ends it). Exits announced
   * while the stream is down are not replayed — the reconciler's poll covers them.
   */
  public watchExits(input: RuntimeAdapterExitWatchInput): Effect.Effect<void, never, Scope.Scope> {
    return scopedExitWatch(() => this.#openExitWatch(input));
  }

  #openExitWatch(input: RuntimeAdapterExitWatchInput): RuntimeAdapterExitWatch {
    const args = [
      "events",
      "--filter",
      "type=container",
      "--filter",
      "event=die",
      "--format",
      "{{json .}}",
    ];
    const namePrefix = `${this.containerNamePrefix}-`;
    const wanted = input.resourceIds === undefined ? undefined : new Set(input.resourceIds);
    let closed = false;
    let stream: DockerEventStream | undefined;
    let reconnectTimer: NodeJS.Timeout | undefined;
    let backoffMs = EVENT_STREAM_RECONNECT_MIN_MS;

    const open = (): void => {
      if (closed) return;
      stream = this.eventStreamOpener({
        args,
        onLine: (line) => {
          // A line proves the stream is healthy; the next drop retries promptly again.
          backoffMs = EVENT_STREAM_RECONNECT_MIN_MS;
          const event = parseDockerDieEvent(line, namePrefix);
          if (event === undefined || (wanted !== undefined && !wanted.has(event.resourceId))) {
            return;
          }
          input.onExit({
            resourceId: event.resourceId,
            result:
              event.exitCode === undefined
                ? { state: "exited" }
                : { state: "exited", exitCode: event.exitCode },
          });
        },
        onEnd: (error) => {
          stream = undefined;
          if (closed) return;
          if (error !== undefined) input.onError?.(error);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            open();
          }, backoffMs);
          reconnectTimer.unref();
          backoffMs = Math.min(backoffMs * 2, EVENT_STREAM_RECONNECT_MAX_MS);
        },
      });
    };
    open();

    return {
      close: () => {
        closed = true;
        if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
        stream?.kill();
        stream = undefined;
      },
    };
  }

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
  public readonly stop = (
    input: RuntimeAdapterStopInput,
  ): Effect.Effect<RuntimeAdapterStopResult, RuntimeAdapterError> => {
    return Effect.gen({ self: this }, function* () {
      const parsed = yield* adapterSync(() => parseRuntimeAdapterStopInput(input));
      if (parsed.phase === "end") return yield* dockerCall(() => this.endContainer(parsed));
      const removed = yield* dockerCall(() => this.removeExecutor(parsed));
      const reference = parsed.reference;
      if (reference !== undefined && this.executorNetworks !== undefined) {
        yield* this.executorNetworks.removed(reference).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Resource reach could not detach a removed executor", {
              container: reference,
              error: error.message,
            }),
          ),
        );
      }
      yield* dockerCall(() => this.removeExecutorNetwork(parsed, removed));
      if (this.egress !== undefined && reference !== undefined) {
        yield* this.removeEgressNetwork(this.egress, reference, dockerCall);
      }
      // The workspace's egress proxy and its two networks, when it had them (a no-op otherwise).
      const proxies = this.proxies;
      if (proxies !== undefined && reference !== undefined) {
        yield* proxies.remove(reference);
      }
      // Retain the control directory: a concurrent launch can reuse it immediately after removal.
      return yield* adapterSync(() =>
        parseRuntimeAdapterStopResult({
          adapter: this.id,
          resourceId: parsed.resourceId,
          outcome: removed.outcome,
        }),
      );
    });
  };

  /**
   * The removal of the container and its sidecar. Answers what the rest of the stop removes: the
   * sidecar network as it was found before the container went.
   */
  private async removeExecutor(parsed: RuntimeAdapterStopInput): Promise<{
    readonly outcome: "stopped" | "not-found";
    readonly network: { id: string } | "absent" | "unknown" | undefined;
    readonly networkName: string | undefined;
  }> {
    let outcome: "stopped" | "not-found" = "stopped";

    const sidecarName = parsed.reference === undefined ? undefined : `${parsed.reference}-docker`;
    const networkName = parsed.reference === undefined ? undefined : `${parsed.reference}-network`;
    // Snapshot sidecar identities before removing the workspace frees its deterministic name.
    // Failed or empty inspections preserve resources rather than falling back to deletion by name.
    // The sidecar network is looked up even when the sidecar is gone: a retained executor's
    // sidecar may have been parked (`parkRetained`) and removed with `--rm`, and its network
    // would otherwise outlive the workspace. Docker refuses to remove a network still in use.
    const service =
      sidecarName === undefined ? undefined : await this.inspectContainerByName(sidecarName);
    // The network without a sidecar only once the sidecar's absence is proven (a failed or
    // inconclusive inspection keeps both — and fails the stop below, so nothing hides them).
    const sidecarAbsent =
      service === undefined && sidecarName !== undefined
        ? await this.isContainerNameAbsent(sidecarName)
        : false;
    const network =
      networkName === undefined || (service === undefined && !sidecarAbsent)
        ? undefined
        : await this.lookupNetwork(networkName);

    // The `remove` phase follows an `end` that already ran the planned stop: nothing to signal.
    if (parsed.fence !== true && parsed.phase !== "remove") await this.plannedStop(parsed);

    try {
      // `-v` takes the container's anonymous volumes with it: the dind sidecar declares one for
      // its image store, and without this every workspace left an orphan volume behind.
      await this.commandRunner("docker", ["rm", "-f", "-v", parsed.resourceId]);
    } catch (error) {
      let gone = isNoSuchContainerError(error);
      let present = false;
      if (!gone) {
        // The error prose didn't identify a missing container. Check structurally before failing
        // so idempotency doesn't hinge on docker's error copy: a follow-up inspect that itself
        // reports the container missing proves it's gone; an inspect that succeeds (container
        // exists) or fails differently (daemon unreachable) means the rm failure is real.
        try {
          await this.inspectContainerState(parsed.resourceId);
          present = true;
        } catch (inspectError) {
          gone = isNoSuchContainerError(inspectError);
        }
      }
      const inProgress = isRemovalInProgressError(error);
      if (!gone && inProgress) {
        // Another removal of this container is under way: wait for it rather than fail a stop
        // that is completing (and record `stop-failed` for it).
        gone = await this.awaitContainerGone(parsed.resourceId, CONCURRENT_REMOVAL_WAIT_MS);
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
      if (!(await this.removeContainerDefinitively(service.id))) {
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
  }

  /** The workspace's sidecar network, once the container and sidecar on it are gone. */
  private async removeExecutorNetwork(
    parsed: RuntimeAdapterStopInput,
    removed: Awaited<ReturnType<DockerRuntimeAdapter["removeExecutor"]>>,
  ): Promise<void> {
    const { network, networkName } = removed;
    const workspace = parsed.reference ?? parsed.resourceId;
    if (network === "unknown") {
      throw createAdapterError(
        "adapter-unavailable",
        `Workspace container '${workspace}' was removed, but whether its network '${networkName ?? ""}' remains could not be told.`,
      );
    }
    if (network !== undefined && network !== "absent") {
      await this.removeNetworkDefinitively(network.id, networkName ?? network.id);
    }
  }

  /**
   * SIGTERM, then up to the grace for sealantd to flush and exit: the grace the container was
   * created with (`STOP_GRACE_LABEL`, longer for a capture-sourced workspace; its StopTimeout on a
   * container created before the label), never below the configured grace. Its failure is not the stop's: a container already gone
   * or already stopped is settled by what follows (the end's own look, or the removal), which
   * also surfaces a daemon that cannot be reached.
   */
  private async plannedStop(parsed: RuntimeAdapterStopInput): Promise<void> {
    const graceSeconds = await this.containerStopGrace(parsed.resourceId);
    await this.commandRunner("docker", [
      "stop",
      "-t",
      String(Math.max(graceSeconds ?? 0, this.stopGraceSeconds)),
      parsed.resourceId,
    ]).catch(() => undefined);
  }

  /**
   * The `end` phase of a stop: the executor ends (the planned SIGTERM and its grace, or the
   * fenced kill) and nothing of it runs once this returns; its container stays, exited, with its
   * disk and sidecar, for the `remove` phase. A container still running after this is a failure
   * (recording "stopped" over it would leak it); one already gone is `not-found`.
   */
  private async endContainer(parsed: RuntimeAdapterStopInput): Promise<RuntimeAdapterStopResult> {
    if (parsed.fence !== true) await this.plannedStop(parsed);
    // Idempotent over an exited container ("is not running"); what the planned stop did not end
    // within its grace, or a fenced stop, ends here (the daemon waits for the exit before it
    // answers a SIGKILL). The state is read after it, never assumed. Its failure is kept for
    // that reading: the daemon answering and refusing (a permission) over a container still
    // running is the runtime's definitive refusal (review 9 #5), so the removal is given up and
    // decided again rather than left issued for good; any other failure is an outcome nobody
    // knows.
    const killFailure = await this.commandRunner("docker", ["kill", parsed.resourceId]).then(
      () => undefined,
      (error: unknown) => error,
    );
    let outcome: "stopped" | "not-found" = "stopped";
    try {
      const state = await this.inspectContainerState(parsed.resourceId);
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
      adapter: this.id,
      resourceId: parsed.resourceId,
      outcome,
    });
  }

  public readonly launch = (
    input: RuntimeAdapterLaunchInput,
    hooks?: RuntimeAdapterLaunchHooks,
  ): Effect.Effect<RuntimeAdapterLaunchResult, RuntimeAdapterError> => {
    return Effect.gen({ self: this }, function* () {
      // The launching fiber is current here (`withLaunchTelemetry`).
      const parsed = withLaunchTelemetry(
        yield* adapterSync(() => parseRuntimeAdapterLaunchInput(input)),
        this.daemonTelemetry,
      );
      const support = this.supports({ blueprint: parsed.blueprint });
      if (!support.supported) {
        return yield* adapterFail(createAdapterError(support.reason, support.message));
      }
      yield* launchStep(() => this.assertRuntimeConfigured(parsed.blueprint.runtime.ociRuntime));

      const containerName = buildContainerName(parsed, this.containerNamePrefix);
      // The directory of the control root this container mounts at `/run/sealant`: the one the
      // launch names, where its caller may already serve `capture.sock` and `session.sock`, else
      // the container's own name. None without a control root.
      const sockets = parsed.blueprint.runtime.executorSockets;
      if (
        this.controlSocketHostDir === undefined &&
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
        this.controlSocketHostDir === undefined
          ? undefined
          : (parsed.controlScope ?? containerName);
      const state: DockerLaunchState = {
        acquisition: undefined,
        dockerService: undefined,
        egressNetworkName: undefined,
        proxyLaunched: false,
        executor: undefined,
      };
      return yield* this.launchContainer(parsed, hooks, containerName, controlScope, state).pipe(
        // The one preservation policy decides: a capture executor that exists (created, adopted,
        // or found ended) is kept with its sidecar — it may hold the only copy of work; anything
        // else is cleaned up as before.
        Effect.catch((error) =>
          failLaunch({
            blueprint: parsed.blueprint,
            identity: state.executor?.identity,
            runtime: state.executor?.ended === true ? "exited" : "running",
            error,
            cleanup: this.cleanupFailedLaunch(
              containerName,
              state.acquisition,
              state.dockerService,
              state.egressNetworkName,
              state.proxyLaunched,
            ),
          }),
        ),
      );
    });
  };

  /** The networks, the sidecar, the container and its readiness: what `launch` cleans up after. */
  private launchContainer(
    parsed: RuntimeAdapterLaunchInput,
    hooks: RuntimeAdapterLaunchHooks | undefined,
    containerName: string,
    controlScope: string | undefined,
    state: DockerLaunchState,
  ): Effect.Effect<RuntimeAdapterLaunchResult, RuntimeAdapterError> {
    return Effect.gen({ self: this }, function* () {
      const sockets = parsed.blueprint.runtime.executorSockets;
      const controlScopeMode =
        sockets?.session === true ? CONTROL_SCOPE_SESSION_MODE : CONTROL_SCOPE_PRIVATE_MODE;
      const holdsCaptures = launchHoldsCaptures(parsed.blueprint);
      const identityOf = (containerId: string): RuntimeLaunchIdentity => ({
        adapter: this.id,
        resourceId: containerId,
        reference: containerName,
        endpoint: this.resolveControlEndpoint(containerId, controlScope ?? containerName),
        ...(controlScope === undefined ? {} : { controlScope }),
      });
      const volumeMountPlan = yield* launchStep(() =>
        this.prepareVolumeLaunchMounts(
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
        const proxies = this.proxies;
        const egress = this.egress;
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
        yield* launchStep(() => this.assertIsolatedGatewaySupport());
        state.proxyLaunched = true;
        const hostPolicy = yield* launchStep(() => this.egressHostPolicy());
        const proxy = yield* proxies.launchProxy({
          workspaceContainer: containerName,
          launch,
          operatorAllowedPrivateCidrs: hostPolicy.operatorAllowedPrivateCidrs,
          hostPublicIps: hostPolicy.hostPublicIps,
        });
        const isolated = proxy.networks.isolated.name;
        state.egressNetworkName = isolated;
        proxied = { proxyIp: proxy.networks.proxyIp, caCertPem: proxy.caCertPem };
        yield* launchStep(() => this.prepareEgressFacts(egress, isolated, cloudMetadataReachable));
        gate = yield* launchStep(() => this.gatedCommand(imageReference, egressProxyGateArgs));
      } else if (this.egress !== undefined) {
        const egress = this.egress;
        const network = yield* this.ensureEgressNetwork(egress, containerName, launchStep);
        state.egressNetworkName = network;
        yield* launchStep(() => this.prepareEgressFacts(egress, network, cloudMetadataReachable));
        gate = yield* launchStep(() => this.gatedCommand(imageReference));
      }
      const args = yield* launchStep(() =>
        this.runArgs(parsed, {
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
        this.runOrAdoptContainer(args, containerName, { keepEnded: holdsCaptures }),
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
      const hooksOfNetworks = this.executorNetworks;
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
          launchStep(() => this.guardNetwork(containerId, containerName, cloudMetadataReachable)),
        ),
        Effect.andThen(
          gate === undefined ? Effect.void : launchStep(() => this.releaseNetworkGate(containerId)),
        ),
        Effect.forkChild,
      );
      // A launch that fails before both settle stops them: neither attaches networks to, nor
      // guards, a container its cleanup is about to remove.
      yield* Effect.gen({ self: this }, function* () {
        // The reach and the guard start their first commands before anything else of the launch.
        yield* Effect.yieldNow;
        yield* reportStartedLaunch(hooks, executor.identity);

        // Interrupting the wait (the launch given up, or a failed guard below) stops it.
        const ready = this.verifyRunning
          ? launchStep(() => this.assertContainerRunning(containerId, containerName)).pipe(
              // Don't report a launch as done until the daemon's control socket is actually
              // accepting — otherwise the control plane reports "ready" before the socket binds
              // (the readiness TOCTOU that surfaced as intermittent "connection closed" in
              // harness.run()).
              Effect.andThen(
                adapterTry((signal) =>
                  this.awaitControlSocketReady(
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
      const endpoint = this.resolveControlEndpoint(containerId, controlScope ?? containerName);

      // The daemon answers: from here a writer can run in the container. A capture-sourced
      // launch that fails past this point keeps the container (`launch-retention.ts`).
      return yield* completeReadyLaunch({
        blueprint: parsed.blueprint,
        identity: executor.identity,
        hooks,
        steps: Effect.gen({ self: this }, function* () {
          // Credential FILE injections happen only after the container is up (and, when
          // verification is enabled, after the readiness wait): a `docker exec` into it.
          const credentialFiles = parsed.credentialFiles ?? [];
          if (credentialFiles.length > 0) {
            yield* launchStep(() =>
              this.writeCredentialFiles(containerId, containerName, credentialFiles),
            );
          }
          return yield* adapterSync(() =>
            parseRuntimeAdapterLaunchResult({
              adapter: this.id,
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
  }

  /**
   * The workspace's Docker service, when it has one, and the `docker run` arguments of its
   * container: its networks, env, mounts, limits and gate.
   */
  private async runArgs(
    parsed: RuntimeAdapterLaunchInput,
    launch: {
      readonly containerName: string;
      readonly controlScope: string | undefined;
      readonly controlScopeMode: number;
      readonly volumeMountPlan: DockerVolumeLaunchMountPlan | undefined;
      readonly gate: ReturnType<typeof networkGateArgs> | undefined;
      readonly proxied: { readonly proxyIp: string; readonly caCertPem: string } | undefined;
      readonly cloudMetadataReachable: boolean;
      readonly imageReference: string;
      readonly holdsCaptures: boolean;
      readonly state: DockerLaunchState;
    },
  ): Promise<Array<string>> {
    const {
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
    } = launch;
    const sockets = parsed.blueprint.runtime.executorSockets;
    const mountArgsForIntent = volumeMountPlan?.mountArgsForIntent ?? dockerBindArgsForIntent;
    const plannedStopGrace = holdsCaptures ? this.captureStopGraceSeconds : this.stopGraceSeconds;
    const dockerServiceEnabled = parsed.blueprint.tooling.services?.docker?.enabled === true;
    const egressNetworkName = state.egressNetworkName;
    // Behind a proxy the workspace stays on its isolated network alone: its Docker service joins
    // that network under the `docker` alias instead of the workspace joining the service's
    // routed bridge, which would give it a way out past the proxy.
    const dockerService = dockerServiceEnabled
      ? await this.provisionDockerService(
          containerName,
          (id, name) => this.guardNetwork(id, name, cloudMetadataReachable),
          proxied === undefined ? undefined : egressNetworkName,
        )
      : undefined;
    state.dockerService = dockerService;
    const dockerServiceAlias = dockerService === undefined ? undefined : "docker";
    const dockerNetworkName = proxied === undefined ? dockerService?.networkName : undefined;
    // Every route the guard adds is one a packet socket could skip: with the guard on, root has
    // no NET_RAW (and `sudo` cannot get it back from the bounding set).
    const guardsRoutes = this.egress !== undefined || !cloudMetadataReachable;
    // SSH "access" now means the gateway should be able to reach a shell over the daemon control
    // socket — it no longer publishes/injects an inner sshd (gateway-spec §4.3). The control reach is
    // always available via `docker exec` (or the §2.2 bind-mount), so no SSH port or `SEALANT_SSH_*`
    // env is plumbed here.
    const workspaceCloneAuth = this.resolveWorkspaceCloneAuth(parsed);
    const workspaceAuthKeyBase64 =
      workspaceCloneAuth?.type === "file-ref"
        ? await this.resolveWorkspaceAuthKeyBase64(workspaceCloneAuth)
        : undefined;
    const workspaceAuthEnvArgs =
      workspaceAuthKeyBase64 === undefined
        ? []
        : ["-e", `SEALANT_WORKSPACE_AUTH_KEY_BASE64=${workspaceAuthKeyBase64}`];
    const workspaceHttpAuthEnvArgs =
      workspaceCloneAuth?.type === "http-token"
        ? [
            "-e",
            `SEALANT_WORKSPACE_HTTP_USERNAME=${workspaceCloneAuth.username}`,
            "-e",
            `SEALANT_WORKSPACE_HTTP_TOKEN=${workspaceCloneAuth.token}`,
          ]
        : [];
    // Connected-account env injections (e.g. CLAUDE_CODE_OAUTH_TOKEN, GITHUB_TOKEN) join the `-e`
    // args with the same exposure profile as the clone tokens above (plaintext-argv hardening is a
    // tracked pre-existing item, design doc §6).
    const credentialEnvArgs = Object.entries(parsed.credentialEnv ?? {}).flatMap(([key, value]) => [
      "-e",
      `${key}=${value}`,
    ]);
    // §2.2 opt-in fast path: bind-mount the daemon's socket *parent dir* to a per-container host dir
    // so the gateway can connect directly. We mount the parent (the daemon creates control.sock
    // inside it) and create the host dir 0700 to the gateway/worker uid before `docker run`.
    const controlSocketMountArgs =
      volumeMountPlan?.controlSocketMountArgs ??
      (await this.buildControlSocketMountArgs(
        controlScope ?? containerName,
        // The legacy mount keeps its directory's mode unless the launch names the scope or asks
        // for the session channel in it.
        parsed.controlScope !== undefined || sockets?.session === true
          ? controlScopeMode
          : undefined,
      ));
    // sealant sets this, not the caller (`SEALANT_*` is refused in caller env): captures and
    // presigned object requests go to the caller's relay in the control scope.
    const captureDialArgs =
      sockets?.capture === true
        ? ["-e", `SEALANT_CAPTURE_DIAL=unix:${EXECUTOR_CONTROL_MOUNT}/${EXECUTOR_CAPTURE_SOCKET}`]
        : [];
    // Worker-staged dotfiles archives ride a read-only bind; boot consumes them synchronously
    // before the control socket binds, so the mount must exist at `docker run` time.
    const dotfilesArchiveArgs =
      parsed.dotfilesArchiveDir === undefined
        ? []
        : [
            ...mountArgsForIntent({
              sourcePath: parsed.dotfilesArchiveDir,
              mountPath: "/run/sealant/dotfiles",
              readOnly: true,
              purpose: "launch-material",
            }),
            "-e",
            "SEALANT_DOTFILES_ARCHIVE_DIR=/run/sealant/dotfiles",
          ];
    // Worker-resolved platform launch env (dotfiles clone auth). After every blueprint env so a
    // stored-spec entry cannot shadow a resolved token; before credentialEnv, which stays last.
    const platformEnvArgs = Object.entries(parsed.platformEnv ?? {}).flatMap(([key, value]) => [
      "-e",
      `${key}=${value}`,
    ]);
    // The transient secret channel: a read-only bind of the worker-staged file plus the boot input
    // naming it. The values never appear in this argv, in container env, or in `docker inspect`.
    const secretEnvArgs =
      parsed.secretEnvDir === undefined
        ? []
        : [
            ...mountArgsForIntent({
              sourcePath: parsed.secretEnvDir,
              mountPath: "/run/sealant/secrets",
              readOnly: true,
              purpose: "launch-material",
            }),
            "-e",
            "SEALANT_SECRET_ENV_FILE=/run/sealant/secrets/env.json",
          ];
    const workspaceNetworks = [dockerNetworkName, this.workspaceNetwork, egressNetworkName].filter(
      (network): network is string => network !== undefined,
    );
    const args = [
      "run",
      "-d",
      "--runtime",
      parsed.blueprint.runtime.ociRuntime,
      "--name",
      containerName,
      // The planned-stop grace rides a label (`plannedStop` reads it). The container's own
      // StopTimeout is what a stop nobody planned gives sealantd — a plain `docker stop`, and
      // dockerd's shutdown and restore, which honor it — so it stays bounded: an hour of it
      // outlasted systemd's stop of docker.service and hung dockerd's restart behind it.
      "--label",
      `${STOP_GRACE_LABEL}=${String(plannedStopGrace)}`,
      "--stop-timeout",
      String(Math.min(this.containerStopTimeoutSeconds, plannedStopGrace)),
      // Caller/project env comes FIRST among all `-e` emissions — see `userEnvArgs`.
      ...userEnvArgs(parsed),
      // Networks: the per-workspace sidecar network first (it carries the `docker` alias the
      // DOCKER_HOST below resolves), then the deployment's shared network when configured. Two
      // `--network` flags on one `run` attach both at creation, so the daemon's boot — which may
      // fetch its plan over the shared network — never races a later `network connect`.
      // Behind a proxy the workspace's own network is an isolated bridge, where the host has no
      // address and never asks for the workspace's: its flags stay plain.
      ...(proxied === undefined
        ? await this.reversePathNetworkArgs(workspaceNetworks)
        : workspaceNetworks.flatMap((network) => ["--network", network])),
      // The host itself stays reachable by name on every engine: a Linux daemon has no
      // `host.docker.internal` of its own, and `host-gateway` resolves to the bridge gateway.
      // Not behind a proxy: the isolated network has no gateway on the host to resolve to.
      ...(proxied === undefined ? ["--add-host", "host.docker.internal:host-gateway"] : []),
      ...(proxied === undefined
        ? []
        : proxiedWorkspaceArgs({ ...proxied, dockerService: dockerServiceAlias !== undefined })),
      ...(dockerServiceAlias === undefined
        ? []
        : ["-e", "DOCKER_HOST=tcp://docker:2375", "-e", "DOCKER_TLS_CERTDIR="]),
      "-w",
      parsed.blueprint.runtime.workingDirectory,
      ...workspaceAuthEnvArgs,
      ...workspaceHttpAuthEnvArgs,
      ...controlSocketMountArgs,
      ...dotfilesArchiveArgs,
      ...secretEnvArgs,
      ...workspaceMountArgs(parsed, mountArgsForIntent),
      ...extraMountArgs(parsed, mountArgsForIntent),
      ...envArgsFromBlueprint(parsed, this.mountAllowedStoreRoots, this.captureStopGraceSeconds),
      // The daemon's trace and Sentry project, after the blueprint's env so a stored spec cannot
      // point the daemon's telemetry elsewhere.
      ...daemonTelemetryEnv(parsed.telemetry).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      ...captureDialArgs,
      // Only a named scope is labelled: without the label, the scope is the container's name.
      ...(parsed.controlScope === undefined
        ? []
        : ["--label", `${CONTROL_SCOPE_LABEL}=${parsed.controlScope}`]),
      ...platformEnvArgs,
      // Injected connected-account credentials come LAST: docker applies last-wins for duplicate
      // -e flags, so a blueprint `runtime.env` entry must not shadow the securely-resolved token
      // (e.g. a user-set GITHUB_TOKEN overriding the injected connected-account identity).
      ...credentialEnvArgs,
      // The capture owner map after everything, so no lane can override it (`captureOwnerMapEnv`).
      ...captureOwnerMapEnv(parsed.blueprint.sources.workspace).flatMap(([key, value]) => [
        "-e",
        `${key}=${value}`,
      ]),
      // A packet socket skips the routing table, so root could reach a refused address with raw
      // frames past the guard's routes. Dropped from the bounding set, `sudo` cannot get it
      // back; `ping` keeps working through Docker's `ping_group_range`.
      ...(guardsRoutes ? ["--cap-drop", "NET_RAW"] : []),
      ...(this.memoryPolicy === undefined
        ? []
        : dockerMemoryArgs((await this.memoryLimits()).workspace)),
      ...(gate?.entrypoint ?? []),
      imageReference,
      ...(gate?.args ?? []),
    ];
    // Never `--rm` a capture workspace: Docker would delete its disk the moment it exits, and
    // an exit (75 after an incomplete final flush) is exactly when that disk is the only copy.
    if (this.autoRemove && !holdsCaptures) {
      args.splice(2, 0, "--rm");
    }
    return args;
  }
}
