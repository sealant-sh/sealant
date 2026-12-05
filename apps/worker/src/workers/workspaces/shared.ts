import type { WorkerEnv } from "@sealant/validators/env";
/**
 * What every piece of the worker's workspace assembly shares: its failure, the steps that read the
 * release's files and the Docker daemon, and how settings become a registry client and a drain's
 * settings. The pieces are `targets/`, `resources/`, `runtimes/` and `stops/`.
 */
import {
  type CaptureDrainSettings,
  createLocalDockerImageStore,
  createZotRegistryClient,
  DEFAULT_CAPTURE_DRAIN_SETTINGS,
  dockerDaemonImagePlatform,
  processImagePlatform,
  type ProcessWorkspaceStopEffectOptions,
  type RegistryClient,
  runBuildkitCommand,
  UnsupportedImagePlatformError,
} from "@sealant/workspaces";
import { Effect, Schema } from "effect";

/**
 * How long a stop of a retained launch, or one Boat's convergence sweep asks for, waits on one
 * executor's capture queue (the expiry reaper's own budget per executor).
 */
export const RETAINED_LAUNCH_DRAIN_BUDGET_MS = 60_000;
// A lifecycle stop waits this long on a capture queue, inside the queue's 15-minute active
// window; a drain that needs longer is finished by the reaper (the stop intent is durable).
export const LIFECYCLE_STOP_DRAIN_BUDGET_MS = 10 * 60 * 1000;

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

export const assemblyStep = <A>(message: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof UnsupportedImagePlatformError
        ? new WorkspaceAssemblyError({ message: cause.message, cause })
        : new WorkspaceAssemblyError({ message, cause }),
  });

/** A stop's options without the drain, which each caller sets with its own budget and label. */
export type StopOptions = Omit<ProcessWorkspaceStopEffectOptions, "captureDrain">;

/**
 * What this worker's Docker daemon builds for. A daemon that does not answer yet (it is still
 * starting) leaves the worker's own architecture, which is the daemon's wherever the two share a
 * host; one that answers with an architecture images are not built for stops the worker.
 */
export const dockerImagePlatform = Effect.tryPromise({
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

export const registryClientFor = (env: WorkerEnv): RegistryClient =>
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

export const captureDrainSettingsFor = (env: WorkerEnv): CaptureDrainSettings => ({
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
