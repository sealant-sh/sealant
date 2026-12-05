import { Context, type Effect } from "effect";

import type { WorkspaceCaptureDrainState } from "../../../schema.js";
import type { WorkspaceCaptureDrainRepoError } from "../shared.js";

export interface WorkspaceCaptureObservationRepoService {
  /**
   * Record an observation outside a drain (the stop that followed it failed or finished, or a
   * discard ended the runtime); the lease is untouched. The state is the writer's: a removal made
   * on the owner's discard is written `discarded` by whoever made it, and one made because the
   * work was saved is written `stopped` even when a discard was requested meanwhile. One thing is
   * kept here: a terminal label never replaces a stronger one (`drainLabelsOutranking`). A row
   * that reads `discarded` is not relabelled by a later `stopped` or `gone`, nor one that reads
   * `stopped` by a later `gone` (a pass that finds the runtime gone after the removal); its state
   * and detail stay as the stronger writer left them.
   */
  readonly recordObservation: (input: {
    readonly runId: string;
    readonly state: WorkspaceCaptureDrainState;
    readonly detail: string | null;
  }) => Effect.Effect<void, WorkspaceCaptureDrainRepoError>;

  /**
   * Mark an observation of the run's executor in flight, BEFORE the request is sent (review 6
   * #5): `token` names it until it is resolved — by `recordStatus` with its answer, or by
   * `closeObservation` when nothing was received. While any is unresolved, nothing sealant holds of
   * the executor counts as current, and no deletion is authorized on it. It lapses `ttlMs` after
   * it was opened (the database's clock), or when its request ended without its answer recorded
   * (`endObservation`); a lapsed fence still counts until an observation opened after it lapsed
   * is recorded. Bumps the evidence version. Answers when it was opened.
   *
   * Refused while the executor's removal is held (`deleting`, decision 21: the deleter decided
   * on the evidence as it stood, and nothing asked after that is admitted before the runtime is
   * gone), once the runtime was asked to make it (`deleting-issued`, whatever its hold: review 8
   * #7) and once it was removed (`deleted`): nothing is opened, nothing may be asked. A removal
   * not yet issued whose hold lapsed (its deleter died) is voided by the observation it admits.
   */
  readonly openObservation: (input: {
    readonly runId: string;
    readonly token: string;
    readonly ttlMs: number;
  }) => Effect.Effect<
    { readonly openedAt: Date } | { readonly refused: "deleting" | "deleted" },
    WorkspaceCaptureDrainRepoError
  >;

  /** Resolve an observation under which nothing was received (the request failed first). */
  readonly closeObservation: (input: {
    readonly runId: string;
    readonly token: string;
  }) => Effect.Effect<void, WorkspaceCaptureDrainRepoError>;

  /**
   * End an observation whose request is over but whose answer was not recorded (e2e 8 F9): it
   * lapses now instead of `ttlMs` after it was opened, since no answer to it can arrive any more.
   * It still counts, as a lapsed fence does, until an observation opened after it ended is
   * recorded — so what it said is outranked only by what the executor answered after it. Bumps
   * the evidence version. A fence already resolved stays resolved (nothing is written).
   */
  readonly endObservation: (input: {
    readonly runId: string;
    readonly token: string;
  }) => Effect.Effect<void, WorkspaceCaptureDrainRepoError>;

  /**
   * Record a capture status sealant received from the run's executor — a drain's, the public flush
   * and status routes', a probe's, a sampler's: every status sealant receives is evidence about the
   * executor's disk, whoever asked (review 5 #3). `fence`: the observation it answers
   * (`openObservation`), resolved by this write, which also resolves every fence that lapsed
   * before it was opened. Ordered by the executor's own history, never by any process's clock
   * (`statusSupersedes`, review 6 #6): it replaces the stored status when its executor-origin
   * position is later, else when its request was sent after the stored one was recorded, else
   * — nothing orders them — only when that cannot make a complete out of an incomplete. Every
   * unsaved answer no answer recorded since covers is kept besides it (`unsaved_statuses`, review
   * 9 #4): an incomparable later answer never erases one. No `fence`: it is taken as read just now, after everything recorded before. `observedAt` is the
   * reader's clock, kept for display only. Bumps the evidence version whether or not it replaced
   * the stored status; answers whether it did. A removal still held (`deleting`) is voided: what
   * sealant received about the executor outranks a decision taken before it. One already issued
   * (`deleting-issued`) cannot be revoked and stays; the bumped version keeps it from being issued
   * again on the old evidence (`reconcileIssuedDeletion`). Atomic under the row lock.
   */
  readonly recordStatus: (input: {
    readonly runId: string;
    readonly status: Readonly<Record<string, unknown>>;
    readonly observedAt: Date;
    readonly fence?: string;
  }) => Effect.Effect<boolean, WorkspaceCaptureDrainRepoError>;
}

/**
 * What sealant observed of a run's executor: the observations in flight that fence a removal, and
 * the statuses and observations recorded.
 */
export class WorkspaceCaptureObservationRepo extends Context.Service<
  WorkspaceCaptureObservationRepo,
  WorkspaceCaptureObservationRepoService
>()(
  "@sealant/db/repositories/workspace-capture-drains/observation/WorkspaceCaptureObservationRepo",
) {}
