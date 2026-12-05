import { Context, type Effect } from "effect";

import type { WorkspaceCaptureDrain } from "../../../schema.js";
import type { WorkspaceCaptureDrainRepoError } from "../shared.js";

export interface WorkspaceCaptureRecoveryRepoService {
  /**
   * May the recovery attempt holding claim `recoveryToken` start the run's executor? `deleting`: a
   * live removal holds it, or one was issued (`deleting-issued`, whatever its hold: only
   * inspecting the runtime settles it); `deleted`: it was removed; `unclaimed`: `recoveryToken`
   * does not hold a live recovery claim (it lapsed, or another attempt holds it) — nothing may be
   * started under it (review 10 residual 2: admission is only ever given under the claim that
   * keeps every other deleter off, `authorizeDeletion`). A removal not yet issued whose hold
   * lapsed is voided (and the evidence version bumped, so its deleter decides again) and recovery
   * is `admitted`.
   */
  readonly admitRecovery: (input: {
    readonly runId: string;
    readonly recoveryToken: string;
  }) => Effect.Effect<
    "admitted" | "deleting" | "deleted" | "unclaimed",
    WorkspaceCaptureDrainRepoError
  >;

  /**
   * Record that the run's executor is retained (its disk holds work not confirmed saved): the
   * first instant stands, the reason is the latest, and recovery is due at once if not scheduled.
   * The observation reads `kept` with the reason.
   */
  readonly markRetained: (input: {
    readonly runId: string;
    readonly reason: string;
  }) => Effect.Effect<void, WorkspaceCaptureDrainRepoError>;

  /**
   * Retained executors whose next recovery attempt is due and that nobody is recovering now (no
   * live recovery lease): the one whose runtime ends soonest first (its platform deadline, review
   * 9 #8), then the most overdue.
   */
  readonly listRetainedDue: (input: {
    readonly limit: number;
    /** Only these runs (executors just recorded retained); absent = every due retention. */
    readonly runIds?: readonly string[];
  }) => Effect.Effect<readonly WorkspaceCaptureDrain[], WorkspaceCaptureDrainRepoError>;

  /**
   * Take the recovery of the run's retained executor for one attempt (review 9 #8): held by
   * `token` for `leaseMs` of database time, when nobody holds it (or its holder's lease lapsed).
   * `false`: another attempt is under way (or it is not retained).
   */
  readonly claimRecovery: (input: {
    readonly runId: string;
    readonly token: string;
    readonly leaseMs: number;
  }) => Effect.Effect<boolean, WorkspaceCaptureDrainRepoError>;

  /** The attempt `token` held ended: its lease is released (fenced on the token). */
  readonly releaseRecovery: (input: {
    readonly runId: string;
    readonly token: string;
  }) => Effect.Effect<void, WorkspaceCaptureDrainRepoError>;

  /** One recovery attempt happened: count it, keep its error (or clear it), schedule the next. */
  readonly recordRecoveryAttempt: (input: {
    readonly runId: string;
    readonly error: string | null;
    readonly nextRecoveryAt: Date;
  }) => Effect.Effect<void, WorkspaceCaptureDrainRepoError>;

  /**
   * Make a retained executor's recovery due now (the owner asked). Returns the row, or
   * `undefined` when the run's executor is not retained.
   */
  readonly requestRecovery: (
    runId: string,
  ) => Effect.Effect<WorkspaceCaptureDrain | undefined, WorkspaceCaptureDrainRepoError>;
}

/**
 * A retained executor's recovery: retention marked, the attempts due, the claim one attempt holds,
 * its admission past any removal, and each attempt recorded.
 */
export class WorkspaceCaptureRecoveryRepo extends Context.Service<
  WorkspaceCaptureRecoveryRepo,
  WorkspaceCaptureRecoveryRepoService
>()("@sealant/db/repositories/workspace-capture-drains/recovery/WorkspaceCaptureRecoveryRepo") {}
