import { PackageResolutionCacheRepo } from "@sealant/db";
import { currentTraceCarrier, type TraceCarrier } from "@sealant/observability";
import {
  publishBoatResourceLinkChanged,
  publishRunExecWakeUp,
  publishWorkspaceStopRequested,
  type PackageStandardizer,
  type RegistryClient,
  type WorkspaceStopReason,
} from "@sealant/workspaces";
import { Effect, Layer, Context, Schema } from "effect";

import { createApiPackageStandardizer } from "../lib/create-package-standardizer.js";
import { createRegistryClient } from "../lib/create-registry-client.js";
import { createWorkspaceBuildJobPublisher } from "../lib/create-workspace-build-job-publisher.js";
import type { WorkspaceBuildJobPublisher } from "../lib/types.js";
import { env } from "../runtime-env.js";

export class PackageStandardizerService extends Context.Service<
  PackageStandardizerService,
  PackageStandardizer
>()("@sealant/api/PackageStandardizerService") {}

export class RegistryClientService extends Context.Service<RegistryClientService, RegistryClient>()(
  "@sealant/api/RegistryClientService",
) {}

export class WorkspaceBuildJobPublisherService extends Context.Service<
  WorkspaceBuildJobPublisherService,
  WorkspaceBuildJobPublisher
>()("@sealant/api/WorkspaceBuildJobPublisherService") {}

export interface RunExecPublisher {
  /**
   * Wakes a worker for a run whose dispatch committed with it (`RunRepo.createRun` with a
   * `dispatch`). The run executes whether or not this lands: a lost wake-up only delays it until
   * the worker's reaper wakes the dispatch again.
   */
  readonly wake: (input: {
    readonly runId: string;
    /** The request's trace, which the run's execution continues (`currentTraceCarrier`). */
    readonly trace?: TraceCarrier | undefined;
  }) => Promise<void>;
}

export class RunExecPublisherService extends Context.Service<
  RunExecPublisherService,
  RunExecPublisher
>()("@sealant/api/RunExecPublisherService") {}

/** Publishing a dispatched run's wake-up failed. */
class RunWakeUpError extends Schema.TaggedError<RunWakeUpError>()("RunWakeUpError", {
  runId: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * Wakes a worker for a dispatched run, continuing the request's trace, and never fails the
 * request: the run's dispatch is already committed, so a wake-up that does not land is logged and
 * left to the worker's reaper, which wakes the dispatch again.
 */
export const wakeDispatchedRun = (runId: string) =>
  Effect.gen(function* () {
    const publisher = yield* RunExecPublisherService;
    const trace = yield* currentTraceCarrier;
    yield* Effect.tryPromise({
      try: () => publisher.wake({ runId, trace }),
      catch: (cause) => new RunWakeUpError({ runId, cause }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "A run's wake-up was not published; the worker's reaper wakes its dispatch again",
          error,
        ).pipe(Effect.annotateLogs({ runId })),
      ),
    );
  });

export interface WorkspaceLifecyclePublisher {
  /** Enqueue a workspace stop (user stop, or the stop half of a restart) for the worker. */
  readonly publishStopRequested: (input: {
    readonly workspaceId: string;
    readonly runId: string;
    readonly stopReason: WorkspaceStopReason;
    /** The request's trace, which the stop continues (`currentTraceCarrier`). */
    readonly trace?: TraceCarrier | undefined;
  }) => Promise<void>;
}

export class WorkspaceLifecyclePublisherService extends Context.Service<
  WorkspaceLifecyclePublisherService,
  WorkspaceLifecyclePublisher
>()("@sealant/api/WorkspaceLifecyclePublisherService") {}

export interface BoatResourceLinkPublisher {
  /**
   * Tell the worker that the link of a workspace with a live Boat run was written or removed, so
   * it applies the link to that run's resource gateway now. The worker's sweep applies it anyway,
   * a little later: a message that is not delivered loses nothing.
   */
  readonly publishLinkChanged: (input: {
    readonly workspaceId: string;
    readonly runId: string;
    /** The request's trace, which applying the link continues (`currentTraceCarrier`). */
    readonly trace?: TraceCarrier | undefined;
  }) => Promise<void>;
}

export class BoatResourceLinkPublisherService extends Context.Service<
  BoatResourceLinkPublisherService,
  BoatResourceLinkPublisher
>()("@sealant/api/BoatResourceLinkPublisherService") {}

export const PackageStandardizerServiceLive = Layer.effect(
  PackageStandardizerService,
  Effect.gen(function* () {
    const cacheRepository = yield* PackageResolutionCacheRepo;

    return createApiPackageStandardizer({
      env,
      cacheRepository,
    });
  }),
);

export const RegistryClientServiceLive = Layer.succeed(
  RegistryClientService,
  createRegistryClient(env),
);

export const WorkspaceBuildJobPublisherServiceLive = Layer.succeed(
  WorkspaceBuildJobPublisherService,
  createWorkspaceBuildJobPublisher(env),
);

export const RunExecPublisherServiceLive = Layer.succeed(RunExecPublisherService, {
  wake: ({ runId, trace }) => publishRunExecWakeUp(env.DATABASE_URL, runId, trace),
});

export const WorkspaceLifecyclePublisherServiceLive = Layer.succeed(
  WorkspaceLifecyclePublisherService,
  {
    publishStopRequested: ({ trace, ...input }) =>
      publishWorkspaceStopRequested(env.DATABASE_URL, input, trace),
  },
);

export const BoatResourceLinkPublisherServiceLive = Layer.succeed(
  BoatResourceLinkPublisherService,
  {
    publishLinkChanged: ({ trace, ...input }) =>
      publishBoatResourceLinkChanged(env.DATABASE_URL, input, trace),
  },
);

export const ControlPlaneCapabilitiesLive = Layer.mergeAll(
  PackageStandardizerServiceLive,
  RegistryClientServiceLive,
  WorkspaceBuildJobPublisherServiceLive,
  RunExecPublisherServiceLive,
  WorkspaceLifecyclePublisherServiceLive,
  BoatResourceLinkPublisherServiceLive,
);
