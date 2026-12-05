import { Context, type Effect } from "effect";

import type { WorkspaceCaptureDrainRepoError } from "../shared.js";

export interface WorkspaceCaptureDeletionRepoService {
  /**
   * Authorize the removal of the run's executor, decided on evidence version `evidenceVersion`
   * (decision 18), and take it as an owned durable transition in the same transaction (review 7
   * #5, decision 21): under the row lock, the version is still current, no observation is in
   * flight and no other deleter holds a live removal; then the row is `deleting`, held by `token`
   * for `leaseMs` (the database's clock). From then on no observation is admitted
   * (`openObservation`), no recovery starts the executor (`admitRecovery`), and a status
   * recorded anyway voids the removal.
   *
   * `authorized`: held by `token`. `changed`: the evidence moved (or is unresolved); decide again
   * on what is current. `held`: another deleter's removal is live — or was issued and its issuer
   * still holds it. `unresolved`: a removal was issued and its issuer's hold lapsed; nobody knows
   * whether the runtime carried it out until it is inspected (`reconcileIssuedDeletion`).
   * `recovering`: a recovery attempt holds the executor (a live recovery claim, `claimRecovery`)
   * and `recoveryToken` is not that claim's: nothing but that attempt removes it until the claim
   * is released or lapses (review 10 residual 2). `deleted`: it was removed.
   */
  readonly authorizeDeletion: (input: {
    readonly runId: string;
    readonly evidenceVersion: number;
    readonly token: string;
    readonly leaseMs: number;
    /** The recovery claim the deleter holds, when the deleter is that recovery attempt. */
    readonly recoveryToken?: string | undefined;
  }) => Effect.Effect<
    "authorized" | "changed" | "held" | "unresolved" | "recovering" | "deleted",
    WorkspaceCaptureDrainRepoError
  >;

  /**
   * Renew the hold of the removal `token` holds, for `leaseMs`. Before it was issued: only while
   * nothing voided it and the evidence it was authorized on is still the current version with no
   * observation in flight. Once issued (`deleting-issued`): while `token` still holds it — the
   * request is out, nothing voids it any more. `false`: not held (decide again, or it was taken
   * over).
   */
  readonly confirmDeletion: (input: {
    readonly runId: string;
    readonly token: string;
    readonly leaseMs: number;
  }) => Effect.Effect<boolean, WorkspaceCaptureDrainRepoError>;

  /**
   * RIGHT BEFORE the runtime call that removes the executor (review 8 #7): the removal is still
   * held by `token`, and the evidence it was authorized on is still the current version with no
   * observation in flight; it becomes `deleting-issued` in the same transaction — from then on it
   * stays exclusionary until its issuer records the outcome or the runtime is inspected
   * (`reconcileIssuedDeletion`), whatever becomes of its hold. A removal taken over as issued
   * already (`reissue`) is issued again only on the same check (review 10 #4): an earlier
   * request staying exclusionary is not permission to send another. When the evidence moved
   * since, nothing is sent, the removal stays issued, and its hold ends so it is settled from the
   * runtime. Renews the hold. Each request is recorded with its own outcome, `unknown` until it
   * is known (`deletion_requests`, review 11 #3); a token sends at most one request. `false`:
   * nothing may be called — decide again.
   */
  readonly issueDeletion: (input: {
    readonly runId: string;
    readonly token: string;
    readonly leaseMs: number;
  }) => Effect.Effect<boolean, WorkspaceCaptureDrainRepoError>;

  /**
   * Settle an issued removal whose issuer's hold lapsed, from what the runtime says of the
   * executor now (review 8 #7). `gone`: it was carried out — `deleted`. `present`: not carried
   * out YET — it failed, never reached the runtime, or is still on its way (review 9 #5: presence
   * proves only that it has not finished). While the evidence it was authorized on is still the
   * current version with no observation in flight, that authorization stands: it is taken over by
   * `token` (fresh hold, still `deleting-issued`) to be issued again (`reissue`; `issueDeletion`
   * checks the evidence again right before that request). Otherwise the
   * evidence changed since, and the executor must be kept — but the earlier request may still
   * act, so the removal stays issued and exclusionary (`outstanding`: nothing is observed or
   * recovered) until the runtime's own bound on a removal request (`fenceMs`, the adapter's
   * `removalFenceMs`) has passed since every request whose outcome is unknown was sent (review 11
   * #3: a refused request is settled, an earlier unknown one is not); only then is it given up (`released`,
   * the evidence version bumped) and decided again on what is current. No `fenceMs`: the runtime
   * gives no such bound, and it stays `outstanding` until the runtime no longer has the executor
   * or the evidence stands again. `held`: its issuer holds it again (or someone took it over);
   * `none`: nothing issued is left to settle. `already-deleted`: it was recorded removed before
   * this call, by its issuer or an earlier settlement: this call settled nothing, and a caller
   * that read it as issued a moment ago has only met its ordinary completion.
   */
  readonly reconcileIssuedDeletion: (input: {
    readonly runId: string;
    readonly runtime: "gone" | "present";
    readonly token: string;
    readonly leaseMs: number;
    readonly fenceMs?: number | undefined;
    /**
     * The evidence version the caller's decision, made on the record as it stands now, still
     * authorizes removal on. A removal already authorized is never blocked by newer evidence
     * that authorizes the same thing: at that exact version it is re-based and issued again.
     */
    readonly reauthorizedVersion?: number | undefined;
  }) => Effect.Effect<
    "deleted" | "already-deleted" | "reissue" | "released" | "outstanding" | "held" | "none",
    WorkspaceCaptureDrainRepoError
  >;

  /**
   * The runtime removed the executor: the row is `deleted` for good (nothing is observed or
   * recovered again). Written whether or not `token` still held it — the removal happened —
   * and answers whether it did.
   */
  readonly completeDeletion: (input: {
    readonly runId: string;
    readonly token: string;
  }) => Effect.Effect<boolean, WorkspaceCaptureDrainRepoError>;

  /**
   * The request `token` sent was not made, or the runtime definitively refused it (it answered and
   * did not act). Never for a call whose outcome is unknown (`lapseIssuedDeletion`). A refusal
   * settles that request alone (review 11 #3, decision 34): the removal is given up — observations
   * resume — only when `token` holds it and no other request it sent has an unknown outcome;
   * otherwise it stays issued and exclusionary, its hold ended, to be settled from the runtime
   * (`reconcileIssuedDeletion`: gone, or the runtime's bound on every unknown request passed).
   */
  readonly releaseDeletion: (input: {
    readonly runId: string;
    readonly token: string;
  }) => Effect.Effect<void, WorkspaceCaptureDrainRepoError>;

  /**
   * The runtime call of the issued removal `token` holds ended with an outcome nobody knows (a
   * transport error after the request may have gone out; review 9 #5): it stays `deleting-issued`
   * and exclusionary, its hold ends now, and whoever finds it settles it from the runtime
   * (`reconcileIssuedDeletion`).
   */
  readonly lapseIssuedDeletion: (input: {
    readonly runId: string;
    readonly token: string;
  }) => Effect.Effect<void, WorkspaceCaptureDrainRepoError>;
}

/**
 * The removal of a run's executor: authorized on current evidence, held, issued, settled from the
 * runtime, and recorded done, refused or unknown.
 */
export class WorkspaceCaptureDeletionRepo extends Context.Service<
  WorkspaceCaptureDeletionRepo,
  WorkspaceCaptureDeletionRepoService
>()("@sealant/db/repositories/workspace-capture-drains/deletion/WorkspaceCaptureDeletionRepo") {}
