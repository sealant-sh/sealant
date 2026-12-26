import type { JobQueuePublishError } from "@sealant/jobs";
import { type TraceCarrier } from "@sealant/observability";
import {
  type PackageStandardizer,
  type RegistryClient,
  type WorkspaceStopReason,
} from "@sealant/workspaces";
import { Context, type Effect } from "effect";

import type { WorkspaceBuildJobPublisher } from "../../lib/types.js";

export class PackageStandardizerService extends Context.Service<
  PackageStandardizerService,
  PackageStandardizer
>()("@sealant/api/services/control-plane-capabilities/PackageStandardizerService") {}

export class RegistryClientService extends Context.Service<RegistryClientService, RegistryClient>()(
  "@sealant/api/services/control-plane-capabilities/RegistryClientService",
) {}

export class WorkspaceBuildJobPublisherService extends Context.Service<
  WorkspaceBuildJobPublisherService,
  WorkspaceBuildJobPublisher
>()("@sealant/api/services/control-plane-capabilities/WorkspaceBuildJobPublisherService") {}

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
  }) => Effect.Effect<void, JobQueuePublishError>;
}

export class RunExecPublisherService extends Context.Service<
  RunExecPublisherService,
  RunExecPublisher
>()("@sealant/api/services/control-plane-capabilities/RunExecPublisherService") {}

export interface WorkspaceLifecyclePublisher {
  /** Enqueue a workspace stop (user stop, or the stop half of a restart) for the worker. */
  readonly publishStopRequested: (input: {
    readonly workspaceId: string;
    readonly runId: string;
    readonly stopReason: WorkspaceStopReason;
    /** The request's trace, which the stop continues (`currentTraceCarrier`). */
    readonly trace?: TraceCarrier | undefined;
  }) => Effect.Effect<void, JobQueuePublishError>;
}

export class WorkspaceLifecyclePublisherService extends Context.Service<
  WorkspaceLifecyclePublisherService,
  WorkspaceLifecyclePublisher
>()("@sealant/api/services/control-plane-capabilities/WorkspaceLifecyclePublisherService") {}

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
  }) => Effect.Effect<void, JobQueuePublishError>;
}

export class BoatResourceLinkPublisherService extends Context.Service<
  BoatResourceLinkPublisherService,
  BoatResourceLinkPublisher
>()("@sealant/api/services/control-plane-capabilities/BoatResourceLinkPublisherService") {}

export interface CredentialRefreshPublisher {
  /**
   * Ask the worker to refresh this login now if it is about to expire: only the worker refreshes.
   * Its sweep refreshes a login a workspace or home holds within a minute anyway, so for those a
   * message that is not delivered loses nothing; a login only inference uses is refreshed by this
   * alone.
   */
  readonly publishRefreshRequested: (input: {
    readonly connectedAccountId: string;
    /** The request's trace, which the refresh continues (`currentTraceCarrier`). */
    readonly trace?: TraceCarrier | undefined;
  }) => Effect.Effect<void, JobQueuePublishError>;
}

export class CredentialRefreshPublisherService extends Context.Service<
  CredentialRefreshPublisherService,
  CredentialRefreshPublisher
>()("@sealant/api/services/control-plane-capabilities/CredentialRefreshPublisherService") {}
