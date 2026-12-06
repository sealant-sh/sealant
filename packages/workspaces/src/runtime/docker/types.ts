/**
 * The `docker` CLI's seams and the adapter's options: what callers and tests hand the adapter.
 */

import { Effect, Schema } from "effect";

import type { DaemonSentryConfig } from "../daemon-telemetry.js";
import type { DockerEgressPolicy, WorkspaceMirrorContainer } from "../docker-egress.js";
import type { DockerMemoryPolicy } from "../docker-memory-limits.js";
import type { DockerVolumeMapping } from "../docker-volume-mounts.js";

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
   * Where each workspace's sealantd reports (`SEALANTD_SENTRY_DSN`); every launch also hands its
   * daemon the launching span. Absent: daemons join the launch's trace and export nothing.
   */
  readonly daemonTelemetry?: DaemonSentryConfig;
  /**
   * Run a workspace whose policy is restricted, or that has a brokered secret, behind its own
   * egress proxy (`<name>-proxy`, `egress-proxy-orchestrator.ts`). Needs `egress` (the subnet pool
   * and the guard) and `controlSocketHostDir` (the proxy's admin socket lives there). Unset: such
   * a workspace is refused before launch, never run without its proxy.
   */
  readonly egressProxy?: {
    /** `SEALANT_EGRESS_PROXY_IMAGE`; defaults to `DEFAULT_EGRESS_PROXY_IMAGE`. */
    readonly image?: string;
    /** See `EgressProxyOrchestratorOptions.ownControlDirectory` (tests that do not run as root). */
    readonly ownControlDirectory?: (directory: string) => Promise<void>;
    /** See `EgressProxyOrchestratorOptions.telemetryHosts`. */
    readonly telemetryHosts?: ReadonlyArray<string>;
  };
}
