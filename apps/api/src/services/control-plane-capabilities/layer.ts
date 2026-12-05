import { PackageResolutionCacheRepo } from "@sealant/db";
import {
  publishBoatResourceLinkChanged,
  publishRunExecWakeUp,
  publishWorkspaceStopRequested,
} from "@sealant/workspaces";
import { Effect, Layer } from "effect";

import { ApiEnv } from "../../config/service.js";
import { createApiPackageStandardizer } from "../../lib/create-package-standardizer.js";
import { createRegistryClient } from "../../lib/create-registry-client.js";
import { createWorkspaceBuildJobPublisher } from "../../lib/create-workspace-build-job-publisher.js";
import {
  BoatResourceLinkPublisherService,
  PackageStandardizerService,
  RegistryClientService,
  RunExecPublisherService,
  WorkspaceBuildJobPublisherService,
  WorkspaceLifecyclePublisherService,
} from "./service.js";

const packageStandardizer: Layer.Layer<
  PackageStandardizerService,
  never,
  PackageResolutionCacheRepo | ApiEnv
> = Layer.effect(
  PackageStandardizerService,
  Effect.gen(function* () {
    const env = yield* ApiEnv;
    const cacheRepository = yield* PackageResolutionCacheRepo;

    return createApiPackageStandardizer({
      env,
      cacheRepository,
    });
  }),
);

const registryClient: Layer.Layer<RegistryClientService, never, ApiEnv> = Layer.effect(
  RegistryClientService,
  Effect.map(ApiEnv, createRegistryClient),
);

const workspaceBuildJobPublisher: Layer.Layer<WorkspaceBuildJobPublisherService, never, ApiEnv> =
  Layer.effect(
    WorkspaceBuildJobPublisherService,
    Effect.map(ApiEnv, createWorkspaceBuildJobPublisher),
  );

const runExecPublisher: Layer.Layer<RunExecPublisherService, never, ApiEnv> = Layer.effect(
  RunExecPublisherService,
  Effect.map(ApiEnv, (env) => ({
    wake: ({ runId, trace }) => publishRunExecWakeUp(env.DATABASE_URL, runId, trace),
  })),
);

const workspaceLifecyclePublisher: Layer.Layer<WorkspaceLifecyclePublisherService, never, ApiEnv> =
  Layer.effect(
    WorkspaceLifecyclePublisherService,
    Effect.map(ApiEnv, (env) => ({
      publishStopRequested: ({ trace, ...input }) =>
        publishWorkspaceStopRequested(env.DATABASE_URL, input, trace),
    })),
  );

const boatResourceLinkPublisher: Layer.Layer<BoatResourceLinkPublisherService, never, ApiEnv> =
  Layer.effect(
    BoatResourceLinkPublisherService,
    Effect.map(ApiEnv, (env) => ({
      publishLinkChanged: ({ trace, ...input }) =>
        publishBoatResourceLinkChanged(env.DATABASE_URL, input, trace),
    })),
  );

/** Every capability above, over the API's settings and the package resolution cache. */
export const layer: Layer.Layer<
  | PackageStandardizerService
  | RegistryClientService
  | WorkspaceBuildJobPublisherService
  | RunExecPublisherService
  | WorkspaceLifecyclePublisherService
  | BoatResourceLinkPublisherService,
  never,
  PackageResolutionCacheRepo | ApiEnv
> = Layer.mergeAll(
  packageStandardizer,
  registryClient,
  workspaceBuildJobPublisher,
  runExecPublisher,
  workspaceLifecyclePublisher,
  boatResourceLinkPublisher,
);
