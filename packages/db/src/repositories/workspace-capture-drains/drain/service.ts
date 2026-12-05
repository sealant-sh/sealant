import { Context, type Effect } from "effect";

import type { WorkspaceCaptureDrain } from "../../../schema.js";
import type {
  WorkspaceCaptureDrainRepoError,
  WorkspaceCaptureDrainProgress,
  WorkspaceCaptureDrainSchedule,
} from "../shared.js";

export interface WorkspaceCaptureDrainRepoService {
  /**
   * Take (or renew) the run's drain lease for `owner`, for `leaseMs` of database time. Succeeds
   * when nobody holds it, the holder's lease expired (its worker died), or `owner` already holds
   * it; returns the row. Returns `undefined` while another owner's lease is live. Atomic: two
   * workers racing for one run get one row between them.
   */
  readonly claimLease: (input: {
    readonly runId: string;
    readonly owner: string;
    readonly leaseMs: number;
  }) => Effect.Effect<WorkspaceCaptureDrain | undefined, WorkspaceCaptureDrainRepoError>;

  /**
   * Write progress and renew the lease, fenced on `owner`: `undefined` when the lease was lost
   * (it expired and another worker took the run), and nothing is written. The lease is fenced on
   * its owner, the label on what the record says: a row that already reads a terminal label
   * (`drainLabelsKeptOverProgress`: `gone`, `stopped`, `discarded`, written by whichever path
   * removed the executor) keeps its state and detail, and every other column is written.
   */
  readonly recordProgress: (input: {
    readonly runId: string;
    readonly owner: string;
    readonly leaseMs: number;
    readonly progress: WorkspaceCaptureDrainProgress;
  }) => Effect.Effect<WorkspaceCaptureDrain | undefined, WorkspaceCaptureDrainRepoError>;

  /** Give the lease up (fenced on `owner`); the observation stays. */
  readonly releaseLease: (input: {
    readonly runId: string;
    readonly owner: string;
  }) => Effect.Effect<void, WorkspaceCaptureDrainRepoError>;

  readonly getByRunId: (
    runId: string,
  ) => Effect.Effect<WorkspaceCaptureDrain | undefined, WorkspaceCaptureDrainRepoError>;

  readonly listByRunIds: (
    runIds: readonly string[],
  ) => Effect.Effect<ReadonlyMap<string, WorkspaceCaptureDrain>, WorkspaceCaptureDrainRepoError>;

  /** Persist the deadline sweep's schedule and throughput sample; the lease is untouched. */
  readonly recordSchedule: (input: {
    readonly runId: string;
    readonly schedule: WorkspaceCaptureDrainSchedule;
  }) => Effect.Effect<WorkspaceCaptureDrain, WorkspaceCaptureDrainRepoError>;

  /** Keep the sealed capture token of the run's executor, for its recovery. */
  readonly storeCaptureToken: (input: {
    readonly runId: string;
    readonly sealed: string;
  }) => Effect.Effect<void, WorkspaceCaptureDrainRepoError>;

  /**
   * Record the owner's request to discard the run's unsaved captures (the audit): the first
   * request's instant and requester stand. Returns the row.
   */
  readonly requestDiscard: (input: {
    readonly runId: string;
    readonly requestedBy: string;
  }) => Effect.Effect<WorkspaceCaptureDrain, WorkspaceCaptureDrainRepoError>;

  /**
   * Record the control plane's attestation that its store holds a sealed FINAL of the run's
   * executor (the latest stands). Returns the row.
   */
  readonly attestCompletion: (input: {
    readonly runId: string;
    readonly executorId: string;
    readonly epoch: number;
    readonly captureN: number;
    readonly attestedBy: string;
    /** The launch identity the attestation named (already matched to the run's). */
    readonly launchId?: string;
    /** When the attesting store recorded the seal, when the attestation said (display only). */
    readonly sealedAt?: Date;
    /** The seal's executor-origin position, when the attestation carried it. */
    readonly origin?: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<WorkspaceCaptureDrain, WorkspaceCaptureDrainRepoError>;
}

/**
 * A run's capture drain record: the drain lease and its progress, the deadline sweep's schedule,
 * the capture token, the owner's discard request and the store's attestation.
 */
export class WorkspaceCaptureDrainRepo extends Context.Service<
  WorkspaceCaptureDrainRepo,
  WorkspaceCaptureDrainRepoService
>()("@sealant/db/repositories/workspace-capture-drains/drain/WorkspaceCaptureDrainRepo") {}
