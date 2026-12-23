import { PackageResolutionCacheRepo } from "@sealant/db";
import { JobQueue } from "@sealant/jobs";
import {
  publishBoatResourceLinkChanged,
  publishCredentialRefreshRequested,
  publishRunExecWakeUp,
  publishWorkspaceStopRequested,
} from "@sealant/workspaces";
import { Effect, Layer } from "effect";

import { ApiEnv } from "../../config/service.js";
import { createApiPackageStandardizer } from "../../lib/create-package-standardizer.js";
import { createRegistryClient } from "../../lib/create-registry-client.js";
import { makeWorkspaceBuildJobPublisher } from "../../lib/create-workspace-build-job-publisher.js";
import {
  BoatResourceLinkPublisherService,
  CredentialRefreshPublisherService,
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

const workspaceBuildJobPublisher: Layer.Layer<WorkspaceBuildJobPublisherService, never, JobQueue> =
  Layer.effect(WorkspaceBuildJobPublisherService, makeWorkspaceBuildJobPublisher);

// Each publisher closes over the process's one job queue, which the API's root provides.
const runExecPublisher: Layer.Layer<RunExecPublisherService, never, JobQueue> = Layer.effect(
  RunExecPublisherService,
  Effect.map(JobQueue, (jobs) => ({
    wake: ({ runId, trace }) =>
      publishRunExecWakeUp(runId, trace).pipe(Effect.provideService(JobQueue, jobs)),
  })),
);

const workspaceLifecyclePublisher: Layer.Layer<
  WorkspaceLifecyclePublisherService,
  never,
  JobQueue
> = Layer.effect(
  WorkspaceLifecyclePublisherService,
  Effect.map(JobQueue, (jobs) => ({
    publishStopRequested: ({ trace, ...input }) =>
      publishWorkspaceStopRequested(input, trace).pipe(Effect.provideService(JobQueue, jobs)),
  })),
);

const boatResourceLinkPublisher: Layer.Layer<BoatResourceLinkPublisherService, never, JobQueue> =
  Layer.effect(
    BoatResourceLinkPublisherService,
    Effect.map(JobQueue, (jobs) => ({
      publishLinkChanged: ({ trace, ...input }) =>
        publishBoatResourceLinkChanged(input, trace).pipe(Effect.provideService(JobQueue, jobs)),
    })),
  );

const credentialRefreshPublisher: Layer.Layer<CredentialRefreshPublisherService, never, JobQueue> =
  Layer.effect(
    CredentialRefreshPublisherService,
    Effect.map(JobQueue, (jobs) => ({
      publishRefreshRequested: ({ trace, ...input }) =>
        publishCredentialRefreshRequested(input, trace).pipe(Effect.provideService(JobQueue, jobs)),
    })),
  );

/** Every capability above, over the API's settings and the package resolution cache. */
export const layer: Layer.Layer<
  | PackageStandardizerService
  | RegistryClientService
  | WorkspaceBuildJobPublisherService
  | RunExecPublisherService
  | WorkspaceLifecyclePublisherService
  | BoatResourceLinkPublisherService
  | CredentialRefreshPublisherService,
  never,
  PackageResolutionCacheRepo | ApiEnv | JobQueue
> = Layer.mergeAll(
  packageStandardizer,
  registryClient,
  workspaceBuildJobPublisher,
  runExecPublisher,
  workspaceLifecyclePublisher,
  boatResourceLinkPublisher,
  credentialRefreshPublisher,
);
