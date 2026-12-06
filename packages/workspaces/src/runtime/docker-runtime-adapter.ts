/**
 * The Docker runtime adapter's public surface. The adapter itself lives in `./docker/`, one module
 * per concern; `./docker/adapter.ts` is where to start reading.
 */

export { DockerRuntimeAdapter } from "./docker/adapter.js";
export { createDefaultEventStreamOpener, createDockerCommandRunner } from "./docker/cli.js";
export {
  DEFAULT_DOCKER_CAPTURE_STOP_GRACE_SECONDS,
  DEFAULT_DOCKER_CONTAINER_STOP_TIMEOUT_SECONDS,
  DEFAULT_DOCKER_STOP_GRACE_SECONDS,
  DEFAULT_NETWORK_GUARD_IMAGE,
  RECOVERY_MARKER_NAME,
  STOP_GRACE_LABEL,
} from "./docker/config.js";
export { isDaemonErrorResponse, isNoSuchContainerError } from "./docker/errors.js";
export { cloudMetadataGuardArgv, networkGuardArgv } from "./docker/guard.js";
export { normalizeContainerToken } from "./docker/launch-args.js";
export {
  ExecutorReachError,
  WorkspaceSubnetError,
  type DockerCommandOptions,
  type DockerCommandResult,
  type DockerCommandRunner,
  type DockerEventStream,
  type DockerEventStreamOpener,
  type DockerExecutorNetworkHooks,
  type DockerRuntimeAdapterOptions,
  type DockerRuntimeCatalog,
  type DockerRuntimeCatalogLoader,
  type DockerSshEndpointExposureStrategy,
  type DockerWorkspaceEgressOptions,
  type DockerWorkspaceSubnets,
} from "./docker/types.js";
