import { Context, Effect, Schema } from "effect";

import { type Run, type RunExecDispatchTrace } from "../../schema.js";

export interface ClaimRunExecDispatchInput {
  readonly runId: string;
  /** This claim: the worker and a token of its own, so a lapsed claim is told from its successor. */
  readonly claimedBy: string;
  /** The kinds this worker reads; a dispatch of another kind is left for a worker that does. */
  readonly kinds: readonly string[];
  readonly now: Date;
  readonly leaseDurationMs: number;
}

/**
 * What a claim found. `claimed`: the run is `running` under this claim, and `payload` is the only
 * copy of what it executes. `not-pending`: no unclaimed dispatch of a known kind (another worker
 * took it, it settled, or the run never had one): nothing to do. `run-not-queued`: the run left
 * `queued` without a worker (it was failed or cancelled), so its dispatch was dropped.
 */
export type RunExecDispatchClaim =
  | {
      readonly outcome: "claimed";
      readonly run: Run;
      readonly kind: string;
      readonly payload: unknown;
      readonly trace: RunExecDispatchTrace | null;
    }
  | { readonly outcome: "not-pending" }
  | { readonly outcome: "run-not-queued"; readonly run: Run };

export interface RenewRunExecDispatchLeaseInput {
  readonly runId: string;
  readonly claimedBy: string;
  readonly now: Date;
  readonly leaseDurationMs: number;
}

/** An unclaimed dispatch, for another wake-up. */
export interface UnclaimedRunExecDispatch {
  readonly runId: string;
  readonly trace: RunExecDispatchTrace | null;
}

/** A claim whose lease lapsed: its worker stopped renewing it. */
export interface LapsedRunExecDispatch {
  readonly runId: string;
  readonly claimedBy: string;
  readonly claimedAt: Date;
  readonly leaseExpiresAt: Date;
}

export interface SettleLapsedRunExecDispatchInput {
  readonly runId: string;
  readonly claimedBy: string;
  readonly now: Date;
  /** What the failed run says happened. */
  readonly errorMessage: string;
}

/**
 * `settled`: the run was failed and its dispatch deleted. `already-settled`: the run had settled
 * (its worker died after the run's last write), and only the dispatch was left. `not-lapsed`: the
 * dispatch changed meanwhile (renewed, finished, or claimed), and nothing changed.
 */
export type SettledRunExecDispatch =
  | { readonly outcome: "settled"; readonly run: Run }
  | { readonly outcome: "already-settled" }
  | { readonly outcome: "not-lapsed" };

export const runExecDispatchRepoOperationSchema = Schema.Literals([
  "claim",
  "renewLease",
  "finish",
  "listUnclaimed",
  "listExpiredUnclaimed",
  "expireUnclaimed",
  "markWoken",
  "listLapsed",
  "settleLapsed",
]);

export class RunExecDispatchRepoError extends Schema.TaggedError<RunExecDispatchRepoError>()(
  "RunExecDispatchRepoError",
  {
    operation: runExecDispatchRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export interface RunExecDispatchRepoService {
  /** Claims the run's dispatch and starts its run, in one transaction (see the module). */
  readonly claim: (
    input: ClaimRunExecDispatchInput,
  ) => Effect.Effect<RunExecDispatchClaim, RunExecDispatchRepoError>;
  /** Renews this claim's lease; `false` when the claim is no longer the dispatch's. */
  readonly renewLease: (
    input: RenewRunExecDispatchLeaseInput,
  ) => Effect.Effect<boolean, RunExecDispatchRepoError>;
  /**
   * Deletes the dispatch under this claim once its run has settled; `false` when it did not (the
   * run is still unsettled, or the claim is not the dispatch's). A dispatch left behind keeps its
   * run in the reaper's sight: its lease lapses, and the reaper settles the run.
   */
  readonly finish: (input: {
    readonly runId: string;
    readonly claimedBy: string;
  }) => Effect.Effect<boolean, RunExecDispatchRepoError>;
  /** Unclaimed dispatches last woken before `wokenBefore`, oldest first. */
  readonly listUnclaimed: (input: {
    readonly wokenBefore: Date;
    readonly limit: number;
  }) => Effect.Effect<readonly UnclaimedRunExecDispatch[], RunExecDispatchRepoError>;
  /** Records that a wake-up was sent for an unclaimed dispatch. */
  readonly markWoken: (input: {
    readonly runId: string;
    readonly now: Date;
  }) => Effect.Effect<void, RunExecDispatchRepoError>;
  /**
   * Fails a run whose dispatch was never claimed and created at or before `createdBefore`, and
   * deletes the dispatch, in one transaction, only while it is still unclaimed: nothing ran.
   */
  readonly expireUnclaimed: (input: {
    readonly runId: string;
    readonly createdBefore: Date;
    readonly now: Date;
    readonly errorMessage: string;
  }) => Effect.Effect<SettledRunExecDispatch, RunExecDispatchRepoError>;
  /** Unclaimed dispatches created at or before `createdBefore`, oldest first. */
  readonly listExpiredUnclaimed: (input: {
    readonly createdBefore: Date;
    readonly limit: number;
  }) => Effect.Effect<readonly UnclaimedRunExecDispatch[], RunExecDispatchRepoError>;
  /** Claims whose lease lapsed at or before `now`, oldest lease first. */
  readonly listLapsed: (input: {
    readonly now: Date;
    readonly limit: number;
  }) => Effect.Effect<readonly LapsedRunExecDispatch[], RunExecDispatchRepoError>;
  /**
   * Fails the run of a lapsed claim and deletes its dispatch, in one transaction, only while the
   * claim is still that one and still lapsed: a renewal that won the race keeps its run.
   */
  readonly settleLapsed: (
    input: SettleLapsedRunExecDispatchInput,
  ) => Effect.Effect<SettledRunExecDispatch, RunExecDispatchRepoError>;
}

export class RunExecDispatchRepo extends Context.Service<
  RunExecDispatchRepo,
  RunExecDispatchRepoService
>()("@sealant/db/repositories/run-exec-dispatches/RunExecDispatchRepo") {}
