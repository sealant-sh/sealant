import { CAPTURE_TOKEN_SECRET_ENV_NAME } from "@sealant/api-contracts/workspace-environment";
import type { CredentialCipherService } from "@sealant/credentials";
/**
 * Recovery of RETAINED executors: capture-sourced executors kept because their disk holds work
 * not confirmed saved (they ended without a complete final flush, or their launch failed after
 * they started). Every path that keeps one records it (`CaptureDrainLedger.markRetained`); this
 * sweep works through them on a backoff, loudly:
 *
 *  1. **Evidence first.** If the one preservation policy now lets the executor go (sealant observed
 *     its final flush complete, the control plane attested a sealed final capture of it, the
 *     owner discarded it, nothing of it is left), it is removed and the retention ends.
 *  2. **Recover.** Otherwise the runtime is asked to bring it back on its own disk
 *     (`RuntimeAdapter.recover`). Docker restarts the kept container (`docker start`): sealantd
 *     boots in its recovery mode (resumes its own staging without materializing over it; no
 *     dotfiles, no lifecycle step, no harness; admission closed), and this sweep drains it at
 *     once — the FINAL flush snapshots both classes and ships. Once the daemon reports the
 *     final flush complete, the executor is removed and the retention ends. An executor is
 *     restarted only when its launch recorded a daemon with sealantd's recovery boot
 *     (`daemon_recovery_boot`, `daemon-recovery.ts`): an older daemon, or one of unknown build,
 *     would run its ordinary boot over the work its disk holds, so it is kept and reported.
 *     A MicroVM whose daemon ended while the VM runs on (sealantd exited 75) keeps its disk until
 *     the platform's cap: its agent starts sealantd again in recovery mode on that disk, handed
 *     the kept capture token with the request, and it is drained the same way — the deadline
 *     sweep makes that recovery due before the cap. A Boat VM is recovered the same way, by its
 *     agent, for as long as Boat has it; one whose launch never started a daemon answers
 *     `nothing-to-save` without a recovery boot.
 *     While it waits, an ended executor has nothing running beside it: its runtime stops what it
 *     no longer needs (`RuntimeAdapter.parkRetained`; Docker: its dockerd sidecar), never its
 *     disk.
 *     A recovery boot that finds nothing to save exits 76 (sealantd `EXIT_NOTHING_TO_SAVE`: the
 *     executor never materialized a capture — it died before its first materialize, e.g. at its
 *     first plan request — and capture starts before any user code, so nothing ran on it). The
 *     runtime reports it (`nothing-to-save`) and the executor is removed, the daemon's own words
 *     recorded with why. Exit 75 (not saved) stays a failed attempt: kept.
 *  3. **Cannot recover.** Kubernetes cannot restart an ended Pod, and its emptyDir lives only as
 *     long as the Pod object; a terminated MicroVM's disk is gone with it. Those are reported as
 *     such (`unsupported`, with what can still be done by hand) and stay retained — never
 *     deleted without evidence. An executor the runtime no longer knows at all is reported LOST.
 *
 * Every failed or unfinished attempt is counted and the next one scheduled on an exponential
 * backoff (`workspace_capture_drains.next_recovery_at`); the owner can make one due now
 * (`POST /v1/workspaces/:id/recover`). Best-effort per executor: one failure never aborts the
 * sweep.
 *
 * Attempts are independent (review 9 #8): each due executor gets its own, dispatched at once in
 * the order its runtime ends (its platform deadline, the soonest first), up to `maxConcurrent`
 * together; every runtime operation of an attempt is bounded (`RecoveryBounds`), and so is the
 * attempt. One attempt per executor at a time, across workers and paths
 * (`CaptureDrainLedger.claimRecovery`): the deadline sweep starts an urgent one itself under the
 * same claim rather than waiting behind a sweep already running.
 */
import {
  WorkspaceAttemptRepo,
  WorkspaceRuntimeInstanceRepo,
  type WorkspaceCaptureDrain,
  WorkspaceCaptureRecoveryRepo,
} from "@sealant/db";
import { NonEmpty } from "@sealant/validators/schema";
import { Cause, Effect, Option, Result, Schema } from "effect";

import {
  executorClaimEvidence,
  isStandbyLaunch,
  runtimeChecksClaimBeforeNothingToSave,
  storedStatusNamesWork,
  runtimeRecoveryTakesSecretEnv,
  runtimeRestartsRetainedExecutors,
  decideExecutorDeletion,
  type ExecutorDeletionBasis,
  type ExecutorRuntimeState,
} from "../runtime/executor-preservation.js";
import {
  hostDirectoryLaunchMaterialStager,
  type LaunchMaterialStager,
} from "../runtime/launch-material.js";
import {
  isRemovalPending,
  type RuntimeAdapterLifecycle,
  type RuntimeAdapterRecoverResult,
} from "../runtime/runtime-adapter.js";
import {
  adapterCall,
  RuntimeCallError,
  runtimeCall,
  runtimeCallError,
} from "../runtime/runtime-call.js";
import {
  sealantTargetForRuntimeInstance,
  type SealantTargetDerivationOptions,
} from "../sealantd/target.js";
import {
  describeDeletionBasis,
  drainCaptureBeforeStop,
  recordedDeletionEvidence,
  removalState,
  removeUnderDeletion,
  authorizedDeletion,
  type CaptureDrainLedger,
  type CaptureDrainSettings,
  type DeletionTicket,
  type RecoveryTicket,
} from "./capture-drain.js";
import { fallingBackTo } from "./errors.js";
import { asLaunchFollowUp } from "./launch-trace.js";

export interface RecoveryBackoff {
  /** The delay after the first failed attempt; doubles with each one after. */
  readonly baseMs: number;
  /** The longest delay between two attempts. */
  readonly maxMs: number;
}

/**
 * The first attempt runs as soon as the executor is retained (the worker starts a sweep when it
 * records one); a failed attempt is retried after 10 s, then 20 s, 40 s, … up to an hour. A
 * recovery that races a control plane still letting go of the session (a boot refused its plan)
 * gets its next chance within seconds, not minutes.
 */
export const DEFAULT_RECOVERY_BACKOFF: RecoveryBackoff = {
  baseMs: 10_000,
  maxMs: 60 * 60_000,
};

/**
 * How long each runtime operation of one recovery attempt may take, and the attempt as a whole
 * (review 9 #8). One past its bound is a failed operation (the attempt is retried on the backoff),
 * never a stalled sweep.
 */
export interface RecoveryBounds {
  readonly inspectMs: number;
  readonly parkMs: number;
  readonly restageMs: number;
  /** The runtime's restart of the executor on its own disk (MicroVM: the agent's request). */
  readonly recoverMs: number;
  /** The removal of an executor the policy let go. */
  readonly removeMs: number;
  /** The whole attempt, its drain included. */
  readonly attemptMs: number;
}

export const DEFAULT_RECOVERY_BOUNDS: RecoveryBounds = {
  inspectMs: 30_000,
  parkMs: 60_000,
  restageMs: 30_000,
  recoverMs: 2 * 60_000,
  removeMs: 5 * 60_000,
  attemptMs: 12 * 60_000,
};

/** How much longer than its attempt's bound an executor's recovery claim is held. */
const RECOVERY_CLAIM_MARGIN_MS = 3 * 60_000;

/** How many recovery attempts one sweep runs at once. */
const DEFAULT_MAX_CONCURRENT = 8;

export interface RecoverRetainedExecutorsOptions {
  readonly runtimeAdapters: readonly RuntimeAdapterLifecycle[];
  readonly targetOptions?: SealantTargetDerivationOptions;
  readonly captureDrain: {
    readonly ledger: CaptureDrainLedger;
    readonly settings: CaptureDrainSettings;
    /** How long one sweep may wait on one recovered executor's queue. */
    readonly budgetMs?: number;
  };
  /** Retained executors handled per sweep, the most overdue first. Default 10. */
  readonly maxPerTick?: number;
  /**
   * Only these runs: the executors just recorded retained, recovered at once rather than behind
   * whatever else is due. Absent: every due retention.
   */
  readonly runIds?: readonly string[];
  readonly backoff?: RecoveryBackoff;
  /** Bounds on each operation of an attempt, and on the attempt (`DEFAULT_RECOVERY_BOUNDS`). */
  readonly bounds?: Partial<RecoveryBounds>;
  /** How many attempts run at once, the soonest-ending runtime first. Default 8. */
  readonly maxConcurrent?: number;
  readonly now?: () => number;
  /**
   * Unseals the capture token kept at launch (`capture_token_sealed`), which a restarted
   * executor's boot needs again. Absent: no restart can be given its token, so none is started.
   */
  readonly credentialCipher?: CredentialCipherService;
  /** Where the executor was created to read its secret env; defaults to host directories. */
  readonly launchMaterialStager?: LaunchMaterialStager;
}

const sealedCaptureTokenSchema = Schema.Struct({ [CAPTURE_TOKEN_SECRET_ENV_NAME]: NonEmpty });

/**
 * The capture token the executor was launched with, unsealed; `undefined` when none was kept,
 * the cipher is not configured, or it cannot be unsealed.
 */
const recoverCaptureToken = (
  sealed: string | null,
  cipher: CredentialCipherService | undefined,
): Effect.Effect<string | undefined> =>
  sealed === null || cipher === undefined
    ? Effect.succeed(undefined)
    : cipher.decrypt(sealed).pipe(
        Effect.map((plaintext) => {
          try {
            const parsed = Schema.decodeUnknownResult(sealedCaptureTokenSchema)(
              JSON.parse(plaintext),
            );
            return Result.isSuccess(parsed)
              ? parsed.success[CAPTURE_TOKEN_SECRET_ENV_NAME]
              : undefined;
          } catch {
            return undefined;
          }
        }),
        fallingBackTo("Executor recovery: unsealing the capture token", undefined),
      );

const DEFAULT_MAX_PER_TICK = 10;
const DEFAULT_DRAIN_BUDGET_MS = 60_000;

/** When the attempt after `attempts` failed ones is due. */
export const nextRecoveryDelayMs = (attempts: number, backoff: RecoveryBackoff): number =>
  Math.min(backoff.maxMs, backoff.baseMs * 2 ** Math.min(Math.max(0, attempts), 30));

/** What one recovery pass over a retained executor concluded. */
export type RecoveryOutcome =
  /** It was removed: the policy found evidence it may go (after recovery, or without it). */
  | "released"
  /** Nothing of it is left: its unsaved captures are lost, and said so. */
  | "lost"
  /** Still retained; the next attempt is scheduled. */
  | "retained";

/**
 * One sweep over the retained executors whose next recovery attempt is due. Returns what each
 * concluded, by run id.
 */
export const recoverRetainedExecutorsEffect = Effect.fn(
  "sealant.runtime.recover_retained_executors",
)(function* (options: RecoverRetainedExecutorsOptions) {
  const drains = yield* WorkspaceCaptureRecoveryRepo;
  if (options.runIds !== undefined && options.runIds.length === 0) {
    return new Map<string, RecoveryOutcome>();
  }
  const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
  const due = yield* drains.listRetainedDue({
    limit: options.maxPerTick ?? DEFAULT_MAX_PER_TICK,
    ...(options.runIds === undefined ? {} : { runIds: options.runIds }),
  });
  // The runtime that ends soonest first (review 9 #8): its platform deadline, as the launch
  // recorded it; none recorded, after every one that has one.
  const instances = yield* Effect.forEach(
    due,
    (row) =>
      runtimeInstances
        .getRuntimeInstanceByRunId(row.runId)
        .pipe(
          fallingBackTo(`Executor recovery · run ${row.runId}: reading its runtime`, undefined),
        ),
    { concurrency: 8 },
  );
  const ordered = due
    .map((row, index) => ({
      row,
      instance: instances[index],
      deadlineMs: instances[index]?.runtimeDeadlineAt?.getTime() ?? Number.POSITIVE_INFINITY,
    }))
    .toSorted((a, b) => a.deadlineMs - b.deadlineMs);
  const outcomes = new Map<string, RecoveryOutcome>();
  // Independent attempts: one that stalls holds only its own slot, never another executor's.
  yield* Effect.forEach(
    ordered,
    ({ row, instance }) =>
      recoveryAttempt(options, row).pipe(
        Effect.tap((outcome) => Effect.sync(() => outcomes.set(row.runId, outcome))),
        // Each attempt is a trace of its own, linked to the executor's launch.
        asLaunchFollowUp("sealant.workspace.recover_executor", instance, {
          "sealant.run_id": row.runId,
        }),
      ),
    { concurrency: Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT), discard: true },
  );
  return outcomes;
});

/**
 * One recovery attempt of one retained executor, under its recovery claim (one attempt per
 * executor at a time, across workers and paths) and bounded as a whole (review 9 #8). An attempt
 * another path holds is left to it (`retained`).
 */
const recoveryAttempt = (options: RecoverRetainedExecutorsOptions, row: WorkspaceCaptureDrain) =>
  Effect.gen(function* () {
    const drains = yield* WorkspaceCaptureRecoveryRepo;
    const { ledger } = options.captureDrain;
    const bounds = { ...DEFAULT_RECOVERY_BOUNDS, ...options.bounds };
    const now = options.now ?? Date.now;
    const backoff = options.backoff ?? DEFAULT_RECOVERY_BACKOFF;
    const claim = yield* ledger.claimRecovery(
      row.runId,
      bounds.attemptMs + RECOVERY_CLAIM_MARGIN_MS,
    );
    if (claim === undefined) {
      yield* Effect.logInfo(
        `Executor recovery · run ${row.runId}: another recovery of its retained executor is under way (or it is no longer retained); left to it.`,
      );
      return "retained" as const;
    }
    const failed = (error: string) =>
      drains
        .recordRecoveryAttempt({
          runId: row.runId,
          error,
          nextRecoveryAt: new Date(now() + nextRecoveryDelayMs(row.recoveryAttempts, backoff)),
        })
        .pipe(
          fallingBackTo(`Executor recovery · run ${row.runId}: recording its attempt`, undefined),
          Effect.as("retained" as const),
        );
    return yield* recoverOne(options, row, bounds, claim).pipe(
      Effect.timeoutOrElse({
        duration: bounds.attemptMs,
        orElse: () =>
          Effect.logError(
            `Executor recovery · run ${row.runId}: not saved · retained · the recovery attempt did not finish within ${String(Math.round(bounds.attemptMs / 1000))} s; it is kept and the next attempt follows the backoff.`,
          ).pipe(Effect.andThen(failed("the recovery attempt did not finish in time"))),
      }),
      Effect.catch((error) =>
        Effect.logError(
          `Executor recovery: run ${row.runId}'s retained executor could not be handled this sweep; it stays retained.`,
          Cause.fail(error),
        ).pipe(Effect.andThen(failed("the recovery attempt failed"))),
      ),
      Effect.ensuring(ledger.releaseRecovery(row.runId, claim)),
    );
  });

/** A stored blueprint names a worktree (`sources.workspace.worktreeId`); undefined: unreadable. */
const blueprintWorktreeSchema = Schema.Struct({
  sources: Schema.Struct({
    workspace: Schema.Struct({ worktreeId: Schema.optional(Schema.String) }),
  }),
});
const blueprintNamesWorktree = (payload: unknown): boolean | undefined => {
  const parsed = Schema.decodeUnknownResult(blueprintWorktreeSchema)(payload);
  return Result.isSuccess(parsed)
    ? parsed.success.sources.workspace.worktreeId !== undefined
    : undefined;
};

/**
 * A runtime call of a recovery attempt, bounded (review 9 #8): past it, it failed, and the runtime
 * work it started is stopped (the timeout interrupts the call).
 */
const boundedCall = <A>(
  call: Effect.Effect<A, RuntimeCallError>,
  boundMs: number,
  what: string,
): Effect.Effect<A, RuntimeCallError> =>
  call.pipe(
    Effect.timeoutOrElse({
      duration: boundMs,
      orElse: () =>
        Effect.fail(
          runtimeCallError(
            what,
            new Error(`${what} did not answer within ${String(Math.round(boundMs / 1000))} s`),
          ),
        ),
    }),
  );

const recoverOne = (
  options: RecoverRetainedExecutorsOptions,
  row: WorkspaceCaptureDrain,
  bounds: RecoveryBounds,
  claim: RecoveryTicket,
) =>
  Effect.gen(function* () {
    const drains = yield* WorkspaceCaptureRecoveryRepo;
    const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
    const { ledger } = options.captureDrain;
    const now = options.now ?? Date.now;
    const backoff = options.backoff ?? DEFAULT_RECOVERY_BACKOFF;
    const runId = row.runId;
    const prefix = `Executor recovery · run ${runId}`;

    const retry = (error: string, delayMs = nextRecoveryDelayMs(row.recoveryAttempts, backoff)) =>
      drains
        .recordRecoveryAttempt({ runId, error, nextRecoveryAt: new Date(now() + delayMs) })
        .pipe(Effect.as("retained" as const));

    const instance = yield* runtimeInstances.getRuntimeInstanceByRunId(runId);
    if (instance === undefined || instance.adapter === null || instance.resourceId === null) {
      yield* Effect.logError(
        `${prefix}: not saved · retained · no runtime identity is recorded for it, so nothing can reach it; it stays on record.`,
      );
      return yield* retry("no runtime identity is recorded for this run");
    }
    const { resourceId, reference } = instance;
    const adapter = options.runtimeAdapters.find((candidate) => candidate.id === instance.adapter);
    if (adapter === undefined) {
      yield* Effect.logError(
        `${prefix}: not saved · retained · no runtime adapter is registered for '${instance.adapter}' on this worker.`,
      );
      return yield* retry(`no runtime adapter is registered for '${instance.adapter}'`);
    }
    const executor = { runId, resourceId, reference };
    const stopReason = instance.stopReason ?? "failed";

    // Remove it and end the retention: only ever on a basis the policy (or the daemon's own
    // nothing-to-save answer) gave, under the ticket holding a removal authorized on recorded
    // evidence (decision 21: re-checked right before the runtime call, `deleted` after). `said`:
    // the daemon's words, kept with the record. Voided before the call (newer evidence): nothing
    // is removed and it is looked at again soon.
    const release = (basis: ExecutorDeletionBasis, ticket?: DeletionTicket, said?: string) =>
      Effect.gen(function* () {
        const removal = yield* removeUnderDeletion({
          ledger,
          runId,
          ticket,
          remove: boundedCall(
            adapterCall(
              "the runtime's removal of the executor",
              adapter.stop({ resourceId, ...(reference === null ? {} : { reference }) }),
            ),
            bounds.removeMs,
            "the runtime's removal of the executor",
          ),
        }).pipe(
          // The runtime accepted the removal and has not finished it (`removalPending`): nothing
          // failed. Nothing is recorded removed, and the next attempt asks the runtime again.
          Effect.catchIf(isRemovalPending, () => Effect.succeed("pending" as const)),
        );
        if (removal === "pending") {
          yield* Effect.logInfo(
            `${prefix}: the ${adapter.id} runtime accepted the removal of the retained executor and has not finished it; asked again soon.`,
          );
          return yield* retry(
            "the runtime accepted the removal of the executor and has not finished it",
            backoff.baseMs,
          );
        }
        if (!removal.removed) {
          return yield* retry(
            "its removal was voided by newer evidence before it was made",
            backoff.baseMs,
          );
        }
        yield* runtimeInstances.markStopped({ runId, stopReason });
        // Nothing of it is left: recorded (best-effort), so the exit reconciler's remains sweep
        // never asks the runtime about it once its retention ends below.
        yield* runtimeInstances
          .markRemoved({ runId, resourceId })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `${prefix}: recording the executor's removal failed.`,
                Cause.fail(error),
              ),
            ),
          );
        const detail = `the retained executor was removed: ${describeDeletionBasis(basis)}${
          said === undefined ? "" : ` (${said})`
        }`;
        // On the owner's discard it reads `discarded`; on every other basis, `stopped`.
        yield* ledger.observe(runId, { state: removalState(basis), detail });
        yield* Effect.logInfo(`${prefix}: ${detail}.`);
        return "released" as const;
      });

    const inspect = adapter.inspect;
    const runtimeNow: Effect.Effect<ExecutorRuntimeState> =
      inspect === undefined
        ? Effect.succeed("unknown")
        : boundedCall(
            adapterCall("the runtime's inspection", inspect.call(adapter, { resourceId })),
            bounds.inspectMs,
            "the runtime's inspection",
          ).pipe(
            Effect.map((result) => result.state),
            fallingBackTo(`${prefix}: inspecting its runtime`, "unknown" as const),
          );

    // 1. Evidence first: an attestation or a discard may have arrived since it was retained.
    const state = yield* runtimeNow;

    // An ended executor waits for its recovery with nothing running beside it: its runtime
    // stops what it no longer needs (Docker: its dockerd sidecar), never its disk. The recovery
    // boot runs no user code, so nothing it does needs them. Best-effort.
    const park = adapter.parkRetained;
    if (state === "exited" && park !== undefined) {
      yield* boundedCall(
        adapterCall(
          "parking the executor",
          park.call(adapter, { resourceId, ...(reference === null ? {} : { reference }) }),
        ),
        bounds.parkMs,
        "stopping what runs beside the executor",
      ).pipe(
        Effect.flatMap((parked) =>
          parked.stopped.length === 0
            ? Effect.void
            : Effect.logInfo(
                `${prefix}: the retained executor ended; stopped ${parked.stopped.join(", ")} beside it while it waits for its recovery (its disk is kept).`,
              ),
        ),
        Effect.catch((error) =>
          Effect.logWarning(
            `${prefix}: stopping what runs beside the ended executor failed; the next attempt tries again.`,
            Cause.fail(error),
          ),
        ),
      );
    }
    // Weighed on the evidence as it stands after the inspection and the parking, and authorized
    // against it (decision 18): an observation recorded meanwhile, or one in flight, is weighed,
    // never raced (review 6 #3).
    const first = yield* authorizedDeletion({
      ledger,
      runId,
      recovery: claim,
      runtime: state,
      removalFenceMs: adapter.removalFenceMs,
      decide: (record) =>
        decideExecutorDeletion({
          captureSourced: true,
          runtime: state,
          ...recordedDeletionEvidence(record, executor),
        }),
    });
    const { decision } = first;
    if (decision.delete) {
      if (decision.basis === "missing") {
        const detail = `the runtime no longer knows the retained executor (${instance.adapter} ${resourceId}); whatever it held that was not saved is lost`;
        yield* Effect.logError(`${prefix}: LOST · ${detail}.`);
        yield* ledger.observe(runId, { state: "gone", detail });
        return "lost" as const;
      }
      return yield* release(decision.basis, first.ticket);
    }
    if (first.heldElsewhere === true) {
      return yield* retry("another path is removing the executor right now", backoff.baseMs);
    }

    // Recovery admission honours a removal (decision 21): an executor whose removal another
    // path holds is not started under it, and one that was removed is not recovered at all.
    // Admitted only under this attempt's live claim: from here until it ends, no other path's
    // removal is authorized over what it starts (review 10 residual 2).
    const admission = yield* ledger.admitRecovery(runId, claim);
    if (admission === "deleted") {
      const detail = `the retained executor was removed by another path (${instance.adapter} ${resourceId}), on the evidence its removal was authorized on`;
      yield* Effect.logWarning(`${prefix}: ${detail}; its retention ends.`);
      yield* ledger.observe(runId, { state: "stopped", detail });
      return "released" as const;
    }
    if (admission !== "admitted") {
      return yield* retry(
        admission === "deleting"
          ? "another path is removing the executor right now"
          : admission === "unclaimed"
            ? "this attempt's recovery claim lapsed before it started anything"
            : "whether another path is removing the executor cannot be read",
        backoff.baseMs,
      );
    }

    // 2. Recover it on its own disk. A restart boots it with the environment it was created
    // with, and its capture token was in the secret env file removed once it was ready: stage the
    // same token again (Mend still honours it for the session) before anything starts it. Without
    // a token nothing is started — a boot without it would exit, not save.
    const stager = options.launchMaterialStager ?? hostDirectoryLaunchMaterialStager;
    const restarts = state === "exited" && runtimeRestartsRetainedExecutors(adapter.id);
    // A runtime that answers for an executor nothing was ever started on is asked whatever the
    // daemon's build and whether or not a token was kept: it refuses a restart itself.
    const asksAnyway = adapter.recoverAnswersUnstarted === true;
    if (restarts && !asksAnyway && instance.daemonRecoveryBoot !== true) {
      // A daemon without sealantd's recovery boot ignores the request for it and runs its
      // ORDINARY boot: it restores the store's head over the staging and edits this disk holds,
      // and runs the lifecycle steps and the harness again. Unknown is treated the same (fail
      // closed). Nothing is started; the executor stays retained with its disk.
      const build = instance.daemonImage ?? "a daemon build sealant did not record";
      const why =
        instance.daemonRecoveryBoot === false
          ? `its daemon (${build}) predates sealantd's recovery boot`
          : `sealant cannot tell whether its daemon (${build}) has sealantd's recovery boot`;
      yield* (row.recoveryAttempts === 0 ? Effect.logError : Effect.logWarning)(
        `${prefix}: not recoverable in place · ${why}. Restarting it would run its ordinary boot (restore, dotfiles, lifecycle steps, harness) over the work its disk holds, so it is kept and not started. Recover its disk by hand, or discard it.`,
      );
      return yield* retry(`not recoverable in place · ${why}`);
    }
    // Docker's restart reads the token from the host directory it was created to read it from:
    // staged there again. The MicroVM agent takes it with the recovery request instead.
    const handsTokenOver = runtimeRecoveryTakesSecretEnv(adapter.id);
    let recoverySecretEnv: Readonly<Record<string, string>> | undefined;
    let restaged = false;
    if (restarts) {
      const token = yield* recoverCaptureToken(
        row.captureTokenSealed ?? null,
        options.credentialCipher,
      );
      const restage = handsTokenOver ? undefined : stager.restageSecretEnv;
      if (
        (token === undefined && !asksAnyway) ||
        (token !== undefined && !handsTokenOver && restage === undefined)
      ) {
        const why =
          token === undefined
            ? row.captureTokenSealed === null || row.captureTokenSealed === undefined
              ? "no capture token was kept at launch"
              : options.credentialCipher === undefined
                ? "the worker has no credential cipher to unseal it"
                : "the kept capture token cannot be unsealed"
            : "this worker cannot stage launch material for it";
        yield* (row.recoveryAttempts === 0 ? Effect.logError : Effect.logWarning)(
          `${prefix}: not recoverable · no capture token · ${why}. The executor is kept and not started.`,
        );
        return yield* retry(`not recoverable · no capture token · ${why}`);
      }
      recoverySecretEnv =
        token === undefined ? undefined : { [CAPTURE_TOKEN_SECRET_ENV_NAME]: token };
    }
    const restage = stager.restageSecretEnv;
    if (restarts && !handsTokenOver && recoverySecretEnv !== undefined && restage !== undefined) {
      const secretEnv = recoverySecretEnv;
      const staged = yield* boundedCall(
        runtimeCall("staging the capture token", () => restage.call(stager, runId, secretEnv)),
        bounds.restageMs,
        "staging the capture token",
      ).pipe(
        Effect.as(undefined),
        Effect.catch((error) =>
          Effect.succeed(error instanceof Error ? error.message : String(error)),
        ),
      );
      if (staged !== undefined) {
        yield* Effect.logError(
          `${prefix}: not saved · retained · staging its capture token again failed: ${staged}. It is kept and not started.`,
        );
        return yield* retry(`staging the capture token failed: ${staged}`);
      }
      restaged = true;
    }
    const recover = adapter.recover;
    const recovered:
      | RuntimeAdapterRecoverResult
      | { readonly outcome: "failed"; readonly detail: string } =
      recover === undefined
        ? {
            outcome: "unsupported",
            detail: `the ${adapter.id} runtime cannot restart an ended executor on its own disk`,
          }
        : yield* boundedCall(
            adapterCall(
              "the runtime's restart of the executor",
              recover.call(adapter, {
                resourceId,
                ...(reference === null ? {} : { reference }),
                ...(handsTokenOver && recoverySecretEnv !== undefined
                  ? { runId, secretEnv: recoverySecretEnv }
                  : {}),
                ...(asksAnyway ? { daemonRecoveryBoot: instance.daemonRecoveryBoot } : {}),
              }),
            ),
            bounds.recoverMs,
            "the runtime's restart of the executor",
          ).pipe(
            Effect.catch((error) =>
              Effect.succeed({
                outcome: "failed" as const,
                detail: error instanceof Error ? error.message : String(error),
              }),
            ),
          );
    switch (recovered.outcome) {
      case "nothing-to-save": {
        // A runtime whose 76 is the guest's own word (a host VM) is believed only for an
        // executor no worktree ever claimed, by sealant's own records (§6.2).
        if (runtimeChecksClaimBeforeNothingToSave(adapter.id)) {
          const launch = yield* Effect.serviceOption(WorkspaceAttemptRepo).pipe(
            Effect.flatMap((repo) =>
              Option.isSome(repo)
                ? Effect.all({
                    blueprint: repo.value
                      .getAttemptSnapshotByRunId(runId)
                      .pipe(Effect.map((found) => found?.blueprintPayload)),
                    attempt: repo.value.getAttemptById(runId),
                  }).pipe(fallingBackTo(`${prefix}: reading its launch`, undefined))
                : Effect.succeed(undefined),
            ),
          );
          const claimed = executorClaimEvidence({
            standbyLaunch:
              launch?.attempt === undefined ? undefined : isStandbyLaunch(launch.attempt.launchId),
            launchNamedWorktree: blueprintNamesWorktree(launch?.blueprint),
            claimRecorded: instance.captureClaimedAt !== null,
            recordedStatusNamesWork:
              storedStatusNamesWork(row.lastStatus) ||
              row.unsavedStatuses.some((entry) => storedStatusNamesWork(entry.status)),
          });
          if (claimed.claimed) {
            if (restaged) {
              yield* runtimeCall("removing its staged secrets", () =>
                stager.removeSecretEnv(runId),
              ).pipe(fallingBackTo(`${prefix}: removing its staged secrets`, undefined));
            }
            const why = `its recovery boot said there is nothing to save, but ${claimed.why}; its disk is kept until a final capture is verified or its owner discards it`;
            yield* Effect.logError(`${prefix}: not saved · retained · ${why}.`);
            return yield* retry(why);
          }
        }
        // sealantd's recovery boot exited 76: the executor never materialized a capture (its
        // worktree is absent or holds only the boot lock), and capture starts before any user
        // code, so nothing ran on it and nothing is lost by removing it. Recorded with the
        // daemon's own words; exit 75 (not saved) never comes here.
        if (restaged) {
          yield* runtimeCall("removing its staged secrets", () =>
            stager.removeSecretEnv(runId),
          ).pipe(fallingBackTo(`${prefix}: removing its staged secrets`, undefined));
        }
        yield* Effect.logWarning(
          `${prefix}: nothing to save · the recovery boot of ${instance.adapter} ${resourceId} found no materialized capture (${recovered.detail}); no user code ran on it. Removing it.`,
        );
        return yield* release("nothing-to-save", undefined, recovered.detail);
      }
      case "missing": {
        const detail = `the runtime no longer knows the retained executor (${instance.adapter} ${resourceId}); whatever it held that was not saved is lost`;
        yield* Effect.logError(`${prefix}: LOST · ${detail}.`);
        yield* ledger.observe(runId, { state: "gone", detail });
        return "lost" as const;
      }
      case "unsupported":
        yield* (row.recoveryAttempts === 0 ? Effect.logError : Effect.logWarning)(
          `${prefix}: not saved · retained · cannot be recovered automatically: ${recovered.detail}`,
        );
        return yield* retry(recovered.detail);
      case "failed":
        if (restaged) {
          yield* runtimeCall("removing its staged secrets", () =>
            stager.removeSecretEnv(runId),
          ).pipe(fallingBackTo(`${prefix}: removing its staged secrets`, undefined));
        }
        yield* Effect.logError(
          `${prefix}: not saved · retained · recovering the executor failed (attempt ${String(row.recoveryAttempts + 1)}): ${recovered.detail}. It is kept; the next attempt follows the backoff.`,
        );
        return yield* retry(recovered.detail);
      case "restarted":
      case "running":
        break;
    }
    if (recovered.outcome === "restarted") {
      yield* Effect.logWarning(
        `${prefix}: the retained executor (${instance.adapter} ${resourceId}) was restarted on its own disk; asking its daemon for a final flush.`,
      );
    }

    const target = sealantTargetForRuntimeInstance(instance, options.targetOptions ?? {});
    if (target === undefined) {
      yield* Effect.logError(
        `${prefix}: not saved · retained · the executor is up but this worker cannot reach its daemon (${instance.adapter}); configure the worker's control reach.`,
      );
      return yield* retry("the executor is up but this worker cannot reach its daemon");
    }
    const outcome = yield* drainCaptureBeforeStop({
      runId,
      target,
      ledger,
      settings: options.captureDrain.settings,
      budgetMs: options.captureDrain.budgetMs ?? DEFAULT_DRAIN_BUDGET_MS,
      label: "recovery",
      runtimeState: runtimeNow.pipe(
        Effect.map((value) => (value === "unknown" ? ("running" as const) : value)),
      ),
    });
    if (restaged) {
      // The daemon read its token at boot (its control socket answered before this drain).
      yield* runtimeCall("removing its staged secrets", () => stager.removeSecretEnv(runId)).pipe(
        fallingBackTo(`${prefix}: removing its staged secrets`, undefined),
      );
    }
    if (outcome.kind === "drained") {
      // Its final flush read complete: removed only while the record still says so, authorized
      // against it (an observation recorded since, or in flight, keeps it).
      const drained = yield* authorizedDeletion({
        ledger,
        runId,
        recovery: claim,
        runtime: "running",
        removalFenceMs: adapter.removalFenceMs,
        decide: (record) => {
          const evidence = recordedDeletionEvidence(record, executor);
          return decideExecutorDeletion({
            captureSourced: true,
            runtime: "running",
            ...evidence,
            drainedNow: evidence.observedComplete,
          });
        },
      });
      if (drained.decision.delete) {
        return yield* release(drained.decision.basis, drained.ticket);
      }
      if (drained.heldElsewhere === true) {
        return yield* retry("another path is removing the executor right now", backoff.baseMs);
      }
      yield* Effect.logError(
        `${prefix}: not saved · retained · its final flush read complete, but ${drained.decision.reason}.`,
      );
      return yield* retry(drained.decision.reason, backoff.baseMs);
    }
    if (outcome.kind === "gone") {
      const detail = `the recovered executor vanished before its final flush completed (${outcome.detail}); whatever it held that was not saved is lost`;
      yield* Effect.logError(`${prefix}: LOST · ${detail}.`);
      yield* ledger.observe(runId, { state: "gone", detail });
      return "lost" as const;
    }
    // Still shipping, or another drain holds it: come back soon, not on the long backoff.
    const moving = outcome.kind === "pending" || outcome.kind === "busy";
    return yield* retry(
      `the recovered executor's final flush is not complete yet (${outcome.kind})`,
      moving ? backoff.baseMs : nextRecoveryDelayMs(row.recoveryAttempts, backoff),
    );
  });
