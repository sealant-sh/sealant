/**
 * The adapter's constants and defaults, and the checks on names an operator configures.
 */

/** The adapter's id, on every launch identity and result it reports. */
export const DOCKER_ADAPTER_ID = "docker" as const;

/** `docker events` reconnect backoff: a dropped stream is retried at once, a dead daemon slowly. */
export const EVENT_STREAM_RECONNECT_MIN_MS = 1_000;
export const EVENT_STREAM_RECONNECT_MAX_MS = 30_000;

/**
 * In-container path of the daemon control socket the workspace entrypoint (`sealantd boot`) listens on.
 * Mirrors `DEFAULT_CONTROL_SOCKET_PATH` in `sealantd/target.ts`; the gateway reaches this over the
 * docker-exec/socat relay (gateway-spec §2.1).
 */
export const CONTROL_SOCKET_CONTAINER_PATH = "/run/sealant/control.sock";

/**
 * The control scope a container mounts at `/run/sealant` when its launch named one
 * (`RuntimeAdapterLaunchInput.controlScope`), on the container itself: `recover` and `locate` read
 * it back, whichever worker launched it. Absent, the scope is the container's name.
 */
export const CONTROL_SCOPE_LABEL = "sealant.control-scope";

/**
 * `/run/sealant` when the workspace's processes reach the caller's `session.sock`
 * (`executorSockets.session`): searchable, never listable, and nothing in it writable but by its
 * owner. `control.sock` stays sealantd's alone (0600) and the staged secrets theirs (0700/0600).
 * Otherwise the scope is the owner's alone (0700), as it always was.
 */
export const CONTROL_SCOPE_SESSION_MODE = 0o711;
export const CONTROL_SCOPE_PRIVATE_MODE = 0o700;

/** Readiness-probe cadence and default budget (overridable via DockerRuntimeAdapterOptions). */
export const READINESS_POLL_INTERVAL_MS = 250;
export const DEFAULT_READINESS_TIMEOUT_MS = 120_000;

export const DEFAULT_DOCKER_SERVICE_IMAGE = "docker:27.5.1-dind-rootless";

/** busybox's `ip`, pinned by index digest; `SEALANT_DOCKER_NETWORK_GUARD_IMAGE` replaces it. */
export const DEFAULT_NETWORK_GUARD_IMAGE =
  "busybox:1.37@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";

/** What an operator does about a guard that cannot run. */
export const NETWORK_GUARD_REMEDY =
  "Make the image pullable from the Docker host, or point SEALANT_DOCKER_NETWORK_GUARD_IMAGE at a reachable copy. A workspace that needs the address sets runtime.network.cloudMetadata.";

/** How long a measured DNS-server or host-address list is reused before it is read again. */
export const EGRESS_FACTS_TTL_MS = 60_000;

/** A guard run's bound, a first pull included: a hung pull or daemon never holds a launch. */
export const NETWORK_GUARD_TIMEOUT_MS = 60_000;
/** The worker's startup pull of the guard image. */
export const NETWORK_GUARD_PULL_TIMEOUT_MS = 300_000;

export const MINIMUM_VOLUME_API_VERSION = { major: 1, minor: 45 } as const;

/**
 * The file whose presence in a container's root makes sealantd boot in recovery mode (sealantd
 * `BootConfig::recovery`): the root of the container's filesystem is outside every capture root.
 */
export const RECOVERY_MARKER_NAME = ".sealantd-recovery";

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

/** How long a stop waits on another removal of the same container before it reports failure. */
export const CONCURRENT_REMOVAL_WAIT_MS = 30_000;
export const CONCURRENT_REMOVAL_POLL_MS = 250;

/** A whole number of seconds above zero as `docker inspect` prints it; `undefined` otherwise. */
export const positiveSeconds = (value: string | undefined): number | undefined => {
  const trimmed = value?.trim() ?? "";
  return /^\d+$/.test(trimmed) && Number(trimmed) > 0 ? Number(trimmed) : undefined;
};

/**
 * Docker's own grammar for a network name (`docker network create`): the value lands in argv, so
 * anything else is refused at construction rather than at the first launch.
 */
export const DOCKER_NETWORK_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export const assertDockerNetworkName = (name: string): string => {
  if (!DOCKER_NETWORK_NAME_PATTERN.test(name)) {
    throw new Error(
      `SEALANT_DOCKER_WORKSPACE_NETWORK is not a valid Docker network name: ${JSON.stringify(name)}.`,
    );
  }
  return name;
};

/** Docker's grammar for a container name is a network name's; the value lands in argv. */
export const assertDockerContainerName = (name: string): string => {
  if (!DOCKER_NETWORK_NAME_PATTERN.test(name)) {
    throw new Error(
      `SEALANT_DOCKER_REGISTRY_MIRROR_CONTAINER is not a valid Docker container name: ${JSON.stringify(name)}.`,
    );
  }
  return name;
};
