import type { createGitHubSourceIntegration } from "@sealant/source-integrations";
import type {
  createDockerCommandRunner,
  createKubernetesLaunchMaterialStager,
  createLiveMicrovmImageApi,
  DockerRuntimeAdapter,
  K8sRuntimeAdapter,
  processWorkspaceBuildJobEffect,
  RegistryClient,
  RuntimeAdapterLifecycle,
} from "@sealant/workspaces";
import { Context } from "effect";

/** The runtimes this worker builds and runs workspaces on, and what their builds reach. */
export interface WorkspaceRuntimesService {
  /** Every registered runtime, each with the builder of the image it boots. */
  readonly runtimes: Parameters<typeof processWorkspaceBuildJobEffect>[0]["runtimes"];
  /** Every runtime's adapter, for the paths that stop, inspect and recover executors. */
  readonly runtimeAdapters: readonly RuntimeAdapterLifecycle[];
  readonly registryClient: RegistryClient;
  readonly gitHubSourceIntegration: ReturnType<typeof createGitHubSourceIntegration>;
  readonly launchMaterialStager:
    | ReturnType<typeof createKubernetesLaunchMaterialStager>
    | undefined;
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
}

/** Built once at start from the worker's settings: a runtime it is not configured for is absent. */
export class WorkspaceRuntimes extends Context.Service<
  WorkspaceRuntimes,
  WorkspaceRuntimesService
>()("@sealant/worker/workers/workspaces/runtimes/WorkspaceRuntimes") {}
