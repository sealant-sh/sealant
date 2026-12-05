import type {
  CaptureDrainLedger,
  CaptureDrainSettings,
  LaunchStopRequest,
  RuntimeAdapterId,
  WorkspaceStopOutcome,
  WorkspaceStopProcessingError,
} from "@sealant/workspaces";
import { Context, type Effect, type Queue, type Tracer } from "effect";

import type { WorkerServices } from "../../../data-access.js";
import type { StopOptions } from "../shared.js";

/** How this worker stops a workspace: the shared stop, the drain before it, and what asks for one. */
export interface WorkspaceStopsService {
  /**
   * Drain before stop (no loss of work product): one durable ledger shared by every path that can
   * tear a capture-sourced runtime down, in every worker process, and its settings.
   */
  readonly captureDrain: {
    readonly ledger: CaptureDrainLedger;
    readonly settings: CaptureDrainSettings;
  };
  /** Executors recorded retained since the recovery sweep last looked: each asks for a sweep. */
  readonly retained: Queue.Dequeue<string>;
  /** What every stop of this worker is made with: its adapters, cipher, drain targets and stager. */
  readonly stopBase: Omit<StopOptions, "runId" | "stopReason" | "workspaceId">;
  /** The shared stop, with the drain budget and label of the path that asks for it. */
  readonly stop: (
    options: StopOptions,
    drain: { readonly budgetMs: number; readonly label: string },
    parentSpan?: Tracer.AnySpan,
  ) => Effect.Effect<WorkspaceStopOutcome, WorkspaceStopProcessingError, WorkerServices>;
  /** Stops a Boat launch that failed after its VM was created, at once, beside the sweeps. */
  readonly onLaunchRetained: (runId: string, adapter: RuntimeAdapterId) => void;
  /** Makes a stop requested while a launch had no executor yet, once the launch records one. */
  readonly onLaunchStopRequested: (request: LaunchStopRequest) => void;
}

/** Its stops run in its own scope, interrupted before the runtimes they reach are released. */
export class WorkspaceStops extends Context.Service<WorkspaceStops, WorkspaceStopsService>()(
  "@sealant/worker/workers/workspaces/stops/WorkspaceStops",
) {}
