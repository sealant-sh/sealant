import type { CredentialCipherService } from "@sealant/credentials";
import {
  WorkspaceAttemptRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  type WorkspaceRuntimeInstance,
  type WorkspaceRuntimeInstanceStopReason,
} from "@sealant/db";
import { logFailure } from "@sealant/observability";
import { Cause, Effect, Schedule, Schema } from "effect";

import {
  decideExecutorDeletion,
  type ExecutorDeletionBasis,
  type ExecutorRuntimeState,
} from "../runtime/executor-preservation.js";
import {
  hostDirectoryLaunchMaterialStager,
  type LaunchMaterialStager,
} from "../runtime/launch-material.js";
import { isRemovalPending, type RuntimeAdapterLifecycle } from "../runtime/runtime-adapter.js";
import { adapterCall, runtimeCall } from "../runtime/runtime-call.js";
import {
  sealantTargetForRuntimeInstance,
  type SealantTargetDerivationOptions,
} from "../sealantd/target.js";
import {
  authorizedDeletion,
  drainCaptureBeforeStop,
  drainPermitsStop,
  recordedDeletionEvidence,
  removalObservation,
  removeUnderDeletion,
  runIsCaptureSourced,
  DEFAULT_CAPTURE_DRAIN_LEASE_MS,
  type AuthorizedDeletion,
  type CaptureDrainClaim,
  type CaptureDrainLedger,
  type CaptureDrainOutcome,
  type CaptureDrainRead,
  type CaptureDrainSettings,
  type DeletionTicket,
} from "./capture-drain.js";
import { swallowingFailure as sharedSwallowingFailure } from "./errors.js";
import { syncBackWorkspaceCredentials } from "./harness-credentials-sync-back.js";
import { linkToLaunch } from "./launch-trace.js";

/**
 * Drain-before-stop for capture-sourced workspaces (`capture-drain.ts`). Absent = no drain (a
 * caller that already drained, or a runtime with nothing to save).
 */
export interface WorkspaceStopCaptureDrain {
  /** Durable drain ownership and progress, shared by every worker (`capture-drain-ledger.ts`). */
  readonly ledger: CaptureDrainLedger;
  readonly settings: CaptureDrainSettings;
  /** How long this one call may wait on the queue before deferring the stop. */
  readonly budgetMs: number;
  /** Who is stopping, for the log lines ("expiry reaper", "lifecycle stop"). */
  readonly label: string;
  /** Its executor already answered a FINAL: the drain polls its status first (review 7 #6). */
  readonly opensWithStatus?: boolean;
  /**
   * Told when the stop passes a point a caller may stop waiting at (review 8 #6): its drain
   * returned, or the runtime's removal — uninterruptible, and as long as the executor's own stop
   * grace — begins. The deadline sweep releases the FINAL permit it holds for this stop there, so
   * a removal never holds up another executor's first FINAL. `removing` is told only once the
   * removal was re-checked and issued, after everything that could still veto it (review 9 #9).
   */
  readonly onPhase?: (phase: WorkspaceStopPhase) => Effect.Effect<void>;
}

/** A point a stop passed that its caller may want to know of (`WorkspaceStopCaptureDrain.onPhase`). */
export type WorkspaceStopPhase =
  /** The drain returned (its FINAL or status answered and recorded, or it gave up): its outcome. */
  | { readonly kind: "drain-ended"; readonly drain: CaptureDrainOutcome["kind"] }
  /**
   * The runtime was asked to remove the executor: told right after the removal was re-checked
   * and issued (`removeUnderDeletion`), never before a step that could still veto it.
   */
  | { readonly kind: "removing" };

/**
 * What one stop call did. Only `stopped` tore the runtime down; the others left it running:
 *
 *  - `draining`: the capture queue is still moving; the next call (the reaper's next tick)
 *    continues the drain and stops once it is empty. Also a removal the runtime accepted and has
 *    not finished (`removalPending`): the work is saved, the runtime still has the executor, and
 *    the next call asks it again.
 *  - `kept`: the daemon answers but its queue stopped moving (`not saved · kept`), the daemon
 *    is silent while the executor runs (`not saved · daemon silent · kept`), the queue is empty
 *    but the daemon did not confirm its final flush complete (`not saved · not confirmed ·
 *    kept`), or the executor ENDED with its disk and nothing proves that disk saved (`not saved ·
 *    executor exited · kept`: retained, and recovery is attempted). Nothing removes it until
 *    the preservation policy (`executor-preservation.ts`) finds evidence it may go.
 *  - `busy`: another drain of the same run is in flight (this worker or another), or the run is
 *    still launching and has recorded no executor: the stop request is on its row, and the
 *    launch hands its executor to a stop once it records it.
 */
export type WorkspaceStopOutcome = "stopped" | "draining" | "kept" | "busy";

export interface ProcessWorkspaceStopEffectOptions {
  /**
   * The workspace whose stored status should settle to "stopped" once the runtime is gone.
   * Absent for ORPHANED instances (workspace row already deleted) — the reaper still tears the
   * container down, there is just no row left to settle.
   */
  readonly workspaceId?: string;
  /** The attempt whose runtime instance is being stopped. */
  readonly runId: string;
  readonly stopReason: WorkspaceRuntimeInstanceStopReason;
  readonly runtimeAdapters: readonly RuntimeAdapterLifecycle[];
  /**
   * Enables the best-effort credential sync-back before the container is destroyed (rotated
   * claude/codex session files must not die with the runtime — interactive/PTY sessions rotate
   * tokens without ever running another exec job). Undefined when SEALANT_CREDENTIALS_KEY is not
   * configured on the worker; the sync-back then only warns for workspaces that carry refs.
   */
  readonly credentialCipher?: CredentialCipherService;
  /** How this worker reaches each runtime family (client TLS for Kubernetes). */
  readonly targetOptions?: SealantTargetDerivationOptions;
  /** Where this worker staged launch material; defaults to host directories (Docker). */
  readonly launchMaterialStager?: LaunchMaterialStager;
  /** Drain a capture-sourced workspace's queue before the runtime goes away. */
  readonly captureDrain?: WorkspaceStopCaptureDrain;
}

export class WorkspaceStopProcessingError extends Schema.TaggedError<WorkspaceStopProcessingError>()(
  "WorkspaceStopProcessingError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const toWorkspaceStopProcessingError = (cause: unknown): WorkspaceStopProcessingError => {
  if (cause instanceof WorkspaceStopProcessingError) {
    return cause;
  }
  return new WorkspaceStopProcessingError({
    message: cause instanceof Error ? cause.message : "Workspace stop failed.",
    cause,
  });
};

const swallowingFailure = (operation: string) =>
  sharedSwallowingFailure("Workspace stop", operation);

/**
 * What the adapter knows of the runtime: `running`, `exited` (ended, its disk may remain) or
 * `missing`. Unknown — no `inspect`, or a failed read — counts as `running`, so the sync-back
 * keeps its chance and nothing is taken for gone.
 */
const runtimeState = (
  adapter: RuntimeAdapterLifecycle,
  resourceId: string,
): Effect.Effect<"running" | "exited" | "missing"> => {
  const inspect = adapter.inspect;
  if (inspect === undefined) {
    return Effect.succeed("running");
  }
  return adapterCall("inspecting the runtime", inspect.call(adapter, { resourceId })).pipe(
    Effect.map((result) => result.state),
    Effect.catch((error) =>
      Effect.logWarning(
        `Workspace stop: inspecting runtime ${resourceId} failed; treating it as running.`,
        Cause.fail(error),
      ).pipe(Effect.as("running" as const)),
    ),
  );
};

const stopOutcome = (outcome: WorkspaceStopOutcome): WorkspaceStopOutcome => outcome;

/**
 * A launch owns the row (`launch_owner`) and has recorded no executor yet: it may be creating one.
 * A row whose launch ownership lapsed counts too: the stranded-launch sweep looks for its executor,
 * and records the launch lost or adopted.
 */
const launchHasNoExecutorYet = (instance: WorkspaceRuntimeInstance): boolean =>
  instance.status === "pending" && instance.resourceId === null && instance.launchOwner !== null;

/** How often a removal voided before its runtime call is decided again before it is kept. */
const REMOVAL_DECISION_ATTEMPTS = 3;

/**
 * Whether the run is capture-sourced: the kind recorded on its runtime instance, else its attempt
 * snapshot, else — nothing says — yes (fail closed; `runIsCaptureSourced`). A failed read aborts
 * the stop.
 */
const isCaptureSourcedRun = (runId: string, sourceKind: string | null | undefined) =>
  Effect.gen(function* () {
    const attempts = yield* WorkspaceAttemptRepo;
    return yield* runIsCaptureSourced({
      runId,
      sourceKind,
      // Read only when the runtime instance records no source kind.
      readSnapshotPayload: Effect.suspend(() => attempts.getAttemptSnapshotByRunId(runId)),
    });
  }).pipe(Effect.mapError(toWorkspaceStopProcessingError));

/**
 * Stop one workspace runtime: remove the container via the runtime adapter, then record the
 * terminal state (`markStopped` on the instance + workspace stored status "stopped").
 *
 * Ordering is deliberate: the adapter stop comes FIRST, and its failure aborts the status writes —
 * recording "stopped" while the container still runs would leak it forever. The reverse gap
 * (container removed, then the process dies before the writes) self-heals: the message is
 * redelivered or the reaper re-drives it, and the adapter stop is idempotent (`not-found` =
 * success). On a runtime that keeps an ended executor's remains (`RuntimeAdapter.keepsRemains`,
 * Docker) the stop is two adapter calls: `end` (nothing of the executor runs once it returns),
 * then the record, then `remove` (its disk, sidecar and network) — so the stop is reported the
 * moment the executor has ended. The removal's failure, or a worker lost between the two, leaves
 * a `stopped` instance with no removal recorded (`markRemoved`), which the exit reconciler's
 * remains sweep removes.
 *
 * The workspace row settles to "stopped" ONLY while this run is still the workspace's
 * `latestRunId`. A restart supersedes the old runtime with a new attempt — its stop half must
 * not stamp "stopped" onto a workspace that is already relaunching (the reaper treats a live
 * container on a stored-"stopped" workspace as stranded and would kill the fresh runtime).
 *
 * With `captureDrain`, every removal of a capture-sourced runtime (or one whose source cannot be
 * read) goes through the one preservation policy (`decideExecutorDeletion`): a live one is
 * drained first (`capture-drain.ts`) and removed once the daemon confirms its final flush
 * complete, or once its daemon is silent AND nothing of the executor is left; an ENDED one keeps
 * its disk, and is removed only when sealant observed its final flush complete, the control plane
 * attested a sealed final capture of it (`completion` on the stop request), or the owner
 * discarded it — otherwise it is retained (recorded, and recovery is attempted). Otherwise the
 * call returns `draining` / `kept` and writes nothing — the reaper's next tick (a stored
 * "stopped" workspace is `stranded` to it; a replaced run is `superseded`) comes back.
 */
export const processWorkspaceStopEffect = Effect.fn("sealant.workspace.remove_runtime")(function* (
  options: ProcessWorkspaceStopEffectOptions,
) {
  const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
  const workspaces = yield* WorkspaceRepo;

  // While the runtime is being removed (a planned stop waits out the executor's own stop grace),
  // the claim this stop holds is renewed, so no other stop takes the run over mid-removal.
  const keepingClaim =
    (claim: CaptureDrainClaim | undefined) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
      const drain = options.captureDrain;
      if (drain === undefined || claim === undefined) {
        return effect;
      }
      const renewEveryMs = Math.max(
        1_000,
        Math.floor((drain.settings.leaseMs ?? DEFAULT_CAPTURE_DRAIN_LEASE_MS) / 3),
      );
      const renew = drain.ledger.read(options.runId).pipe(
        Effect.flatMap((read) =>
          read.readable && read.entry !== undefined
            ? drain.ledger.save(options.runId, claim.token, read.entry, undefined)
            : Effect.succeed(false),
        ),
        Effect.asVoid,
      );
      return Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            renew.pipe(
              Effect.delay(renewEveryMs),
              Effect.repeat(Schedule.spaced(renewEveryMs)),
              logFailure(
                `Workspace stop of run ${options.runId}: its drain claim renewal stopped.`,
              ),
            ),
          );
          return yield* effect;
        }),
      );
    };

  const settleWorkspaceRow = Effect.gen(function* () {
    if (options.workspaceId === undefined) {
      return;
    }
    const workspace = yield* workspaces.getWorkspaceById(options.workspaceId);
    if (workspace === undefined || workspace.latestRunId !== options.runId) {
      return;
    }
    yield* workspaces.setWorkspaceStatus({ id: options.workspaceId, status: "stopped" });
  }).pipe(swallowingFailure("workspace-status update"));

  // Record that this stop is under way, then remove the runtime. From the first write on, an
  // exit the runtime reports is this planned stop completing (the exit reconciler records it
  // stopped, never failed). A failure is recorded on the drain (`stop-failed`, with the error)
  // before it propagates; the stop intent is durable, so the next sweep retries it. A removal
  // authorized on recorded evidence runs under its ticket (decision 21): re-checked right before
  // the runtime call — `voided` when newer evidence arrived since it was authorized (nothing is
  // removed; the caller decides again) — and recorded `deleted` once the executor was removed:
  // on a runtime that keeps remains, once it has ENDED under this removal and been recorded
  // stopped (its remains are slated, and the remains sweep takes them if this call cannot).
  const stopRuntime = (input: {
    readonly adapter: RuntimeAdapterLifecycle;
    readonly resourceId: string;
    readonly reference: string | null;
    readonly fence: boolean;
    readonly drain: WorkspaceStopCaptureDrain | undefined;
    /** The run's drain claim this stop holds: renewed while the runtime is being removed. */
    readonly claim?: CaptureDrainClaim | undefined;
    /** Holds the removal it was authorized on (decision 21); absent when it rests on none. */
    readonly ticket?: DeletionTicket | undefined;
  }) =>
    Effect.gen(function* () {
      yield* runtimeInstances.markStopRequested({
        runId: options.runId,
        stopReason: options.stopReason,
      });
      const removal = yield* removeUnderDeletion({
        ledger: options.captureDrain?.ledger,
        runId: options.runId,
        ticket: input.ticket,
        // Told once nothing can veto the removal any more (review 9 #9).
        onIssued: options.captureDrain?.onPhase?.({ kind: "removing" }) ?? Effect.void,
        remove: Effect.gen(function* () {
          const stopInput = {
            resourceId: input.resourceId,
            ...(input.reference === null ? {} : { reference: input.reference }),
            ...(input.fence ? { fence: true } : {}),
          };
          const stop = (phase?: "end" | "remove") =>
            input.adapter
              .stop(phase === undefined ? stopInput : { ...stopInput, phase })
              .pipe(Effect.mapError((error) => toWorkspaceStopProcessingError(error.cause)));
          const recordStopped = Effect.suspend(() =>
            runtimeInstances.markStopped({ runId: options.runId, stopReason: options.stopReason }),
          ).pipe(Effect.mapError(toWorkspaceStopProcessingError));
          // The runtime confirmed nothing of the executor is left. Best-effort: unrecorded, the
          // remains sweep asks the runtime once more (idempotent) and records it then.
          const recordRemoved = Effect.suspend(() =>
            runtimeInstances.markRemoved({ runId: options.runId, resourceId: input.resourceId }),
          ).pipe(swallowingFailure("removal record"));
          if (input.adapter.keepsRemains !== true) {
            // One call ends and removes the executor: recorded stopped and removed after it.
            yield* stop();
            yield* recordStopped;
            yield* recordRemoved;
            return;
          }
          // Two phases, with the record between them: the stop is recorded the moment nothing of
          // the executor runs any more, not after its disk is removed too (on Docker, removing a
          // workspace's writable layer took 4 s of every Stop; Mend, 2026-10-03). The end's failure
          // is the stop's failure: recording "stopped" over a running container would leak it.
          // The removal's is not: the executor has ended and is recorded, and the exit
          // reconciler's remains sweep takes what a `stopped` instance with no removal recorded
          // left (`listStoppedWithRemains`).
          yield* stop("end");
          yield* recordStopped;
          yield* stop("remove").pipe(
            Effect.flatMap(() => recordRemoved),
            Effect.catch((error) =>
              Effect.logWarning(
                `Workspace stop: run ${options.runId} ended and was recorded stopped; removing its remains failed: ${error.message}. The exit reconciler's remains sweep retries.`,
              ),
            ),
          );
        }).pipe(keepingClaim(input.claim)),
        // Once re-checked, the removal runs to its end: a caller's bound (the deadline sweep's)
        // never interrupts a runtime call half-made or its hold's release or completion.
      }).pipe(Effect.uninterruptible);
      if (!removal.removed) {
        return "voided" as const;
      }
      return "stopped" as const;
    }).pipe(
      Effect.mapError(toWorkspaceStopProcessingError),
      // The runtime accepted the removal and has not finished it: not a failure. Nothing was
      // recorded stopped, the removal stays issued (its hold ended), and the next call settles it.
      Effect.catchIf(isRemovalPending, (error) =>
        (input.drain === undefined
          ? Effect.void
          : input.drain.ledger.observe(options.runId, {
              state: "stop-failed",
              detail: `the runtime accepted the removal and has not finished it (${error.message}); nothing of the executor is released until it has, and every sweep asks the runtime again`,
            })
        ).pipe(Effect.as("pending" as const)),
      ),
      Effect.tapError((error) =>
        input.drain === undefined
          ? Effect.void
          : input.drain.ledger.observe(options.runId, {
              state: "stop-failed",
              detail: `removing the runtime failed: ${error.message}; every sweep retries the stop`,
            }),
      ),
    );

  // After the runtime is gone and recorded stopped: drop worker-staged launch material
  // (best-effort — a directory the container re-owned must not fail a stop that already
  // happened: that failure used to strand the row), settle the workspace row.
  const finishStop = Effect.gen(function* () {
    yield* runtimeCall("removing staged launch material", () =>
      (options.launchMaterialStager ?? hostDirectoryLaunchMaterialStager).removeAll(options.runId),
    ).pipe(swallowingFailure("launch-material removal"));
    yield* settleWorkspaceRow;
  });

  const readInstance = runtimeInstances
    .getRuntimeInstanceByRunId(options.runId)
    .pipe(Effect.mapError(toWorkspaceStopProcessingError));
  const firstRead = yield* readInstance;

  // This stop acts on an executor another trace launched: point back at it.
  yield* linkToLaunch(firstRead);

  // A launch still holds the run and has recorded no executor: one may be starting right now.
  // Recording the row `stopped` would refuse every write the launch makes after it, its executor
  // among them, and leave that executor running with nothing on record. The stop request is
  // recorded instead (the row stays the launch's), and the row read again: an executor recorded
  // in between is stopped below like any other; otherwise every write the launch makes of its
  // executor finds the request, and the launch hands the executor to a stop as soon as it records
  // it (`onLaunchStopRequested` in `process-workspace-build-job.ts`).
  const instance =
    firstRead !== undefined && launchHasNoExecutorYet(firstRead)
      ? yield* runtimeInstances
          .markStopRequested({ runId: options.runId, stopReason: options.stopReason })
          .pipe(Effect.mapError(toWorkspaceStopProcessingError), Effect.andThen(readInstance))
      : firstRead;

  if (instance !== undefined && launchHasNoExecutorYet(instance)) {
    yield* Effect.logInfo(
      `Workspace stop: run ${options.runId} is still launching and has recorded no executor; the stop request is on its row, and the launch hands its executor to a stop once it records it.`,
    );
    // The launch's staged material stays: the launch is still reading it.
    yield* settleWorkspaceRow;
    return stopOutcome("busy");
  }

  if (instance === undefined) {
    // Nothing was ever launched for this run; still settle the workspace row (guarded above) so a
    // stop requested against a stranded workspace converges instead of looping through the DLQ.
    yield* settleWorkspaceRow;
    return stopOutcome("stopped");
  }

  const { adapter: adapterId, resourceId, reference } = instance;
  if (instance.status !== "stopped" && adapterId !== null && resourceId !== null) {
    const adapter = options.runtimeAdapters.find((candidate) => candidate.id === adapterId);
    if (adapter === undefined) {
      return yield* Effect.fail(
        new WorkspaceStopProcessingError({
          message: `No runtime adapter is registered for '${adapterId}' (run ${options.runId}).`,
        }),
      );
    }

    const target = sealantTargetForRuntimeInstance(instance, options.targetOptions ?? {});
    const drain = options.captureDrain;
    // No drain ledger (a caller that passed no `captureDrain`) is NOT "no evidence needed": nothing
    // of a completion, attestation or discard is known, exactly as an unreadable record.
    const readRecord: Effect.Effect<CaptureDrainRead> =
      drain === undefined ? Effect.succeed({ readable: false }) : drain.ledger.read(options.runId);
    const discard = yield* readRecord.pipe(
      Effect.map((read) => (read.readable ? read.entry?.discardRequested : undefined)),
    );

    // The owner discarded this run's unsaved captures (recorded, with who and when, by the API).
    // Nothing is drained and nothing is kept: the runtime is terminated outright. What is logged
    // before the adapter answers is the request; only its success is the termination.
    const discardRuntime = (
      discarding: WorkspaceStopCaptureDrain,
      requested: { readonly atMs: number; readonly by: string },
      /** The run's drain claim, when the caller holds it: renewed while the runtime is removed. */
      claim?: CaptureDrainClaim,
    ) =>
      Effect.gen(function* () {
        const audit = `by ${requested.by}, requested ${new Date(requested.atMs).toISOString()}`;
        yield* Effect.logWarning(
          `Workspace stop (${discarding.label}): run ${options.runId}: unsaved captures discard requested by the owner (${audit}); terminating the runtime without a drain.`,
        );
        const terminated = yield* stopRuntime({
          adapter,
          resourceId,
          reference,
          fence: true,
          drain: discarding,
          claim,
        });
        if (terminated === "pending") {
          // Accepted by the runtime and not finished: the discard stands, and the next call asks.
          return stopOutcome("draining");
        }
        const detail = `unsaved captures discarded at the owner's request (${audit}); the runtime was terminated without a drain`;
        yield* Effect.logError(
          `Workspace stop (${discarding.label}): run ${options.runId}: ${detail}.`,
        );
        yield* discarding.ledger.observe(options.runId, { state: "discarded", detail });
        yield* finishStop;
        return stopOutcome("stopped");
      });

    if (drain !== undefined && discard !== undefined) {
      return yield* discardRuntime(drain, discard);
    }

    // The source is read whether or not a drain was passed: an omitted `captureDrain` says nothing
    // about the executor, so a capture-sourced or unknown one goes through the policy like any other.
    const captureSourced = yield* isCaptureSourcedRun(options.runId, instance.sourceKind);

    // One stop of a capture executor at a time: the stop holds the run's drain claim from before
    // it looks at the executor until the runtime is removed (or it leaves it kept). Another stop
    // or drain of the same run — a lifecycle stop still removing the runtime its drain just
    // saved, while the reaper sees the workspace `stopped` and the runtime not yet gone — finds
    // the claim held and leaves the run to it (`busy`): no second FINAL flush, no retries at a
    // daemon that is shutting down, no second removal. A holder that died loses the claim when
    // its lease lapses, and the next sweep takes the run over.
    const claim =
      drain === undefined || !captureSourced ? undefined : yield* drain.ledger.claim(options.runId);
    if (drain !== undefined && captureSourced && claim === undefined) {
      yield* Effect.logDebug(
        `Workspace stop (${drain.label}): run ${options.runId}: another stop or drain holds this run; it is left to it.`,
      );
      return stopOutcome("busy");
    }
    const holdingClaim = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      drain === undefined || claim === undefined
        ? effect
        : effect.pipe(Effect.ensuring(drain.ledger.release(options.runId, claim.token)));

    return yield* holdingClaim(
      Effect.gen(function* () {
        if (adapter.stopRequestBeforeDrain === true) {
          // This runtime's own launch and link paths read the stop request as their fence: it is
          // recorded now, under the claim and before anything is asked of the executor, not at
          // the removal a drain later.
          yield* runtimeInstances
            .markStopRequested({ runId: options.runId, stopReason: options.stopReason })
            .pipe(Effect.mapError(toWorkspaceStopProcessingError));
        }
        // Read under the claim: a drain that held the run until now may have recorded its outcome.
        const record = yield* readRecord;
        const recorded = record.readable ? record.entry : undefined;
        // So may the owner's discard have been, since this stop first read the record and before
        // it took the claim. It is honoured here as it is above: the executor is not drained, and
        // nothing is weighed for it but the discard.
        if (drain !== undefined && recorded?.discardRequested !== undefined) {
          return yield* discardRuntime(drain, recorded.discardRequested, claim);
        }
        const state = yield* runtimeState(adapter, resourceId);
        const drainedBefore = captureSourced ? recorded : undefined;
        const executor = { runId: options.runId, resourceId, reference };
        // The one preservation policy: may this executor (and its disk) be removed now? Weighed
        // on the evidence as it stands AFTER the last thing learned about the executor (its
        // runtime state, a drain), and authorized against it (decision 18): an observation
        // recorded meanwhile — the public status route, a probe, another drain — or one still in
        // flight is weighed, never raced (review 6 #3). `drainedNow`: this stop's drain read the
        // final flush complete, and the record still says so.
        const decide = (runtime: ExecutorRuntimeState, drainedNow: boolean) =>
          authorizedDeletion({
            ledger: drain?.ledger,
            runId: options.runId,
            runtime,
            removalFenceMs: adapter.removalFenceMs,
            decide: (current) => {
              const evidence = recordedDeletionEvidence(current, executor);
              return decideExecutorDeletion({
                captureSourced,
                runtime,
                ...evidence,
                drainedNow: drainedNow && evidence.observedComplete,
              });
            },
          });

        // Remove the runtime the policy let go, under the ticket that holds its removal; a
        // capture-sourced one records how it went. `voided`: newer evidence arrived after the
        // removal was authorized, and nothing was removed.
        const removeRuntime = (basis: ExecutorDeletionBasis, ticket: DeletionTicket | undefined) =>
          Effect.gen(function* () {
            const stopped = yield* stopRuntime({
              adapter,
              resourceId,
              reference,
              fence: false,
              drain: captureSourced ? drain : undefined,
              claim,
              ticket,
            });
            if (stopped === "voided") {
              return "voided" as const;
            }
            if (stopped === "pending") {
              return stopOutcome("draining");
            }
            yield* finishStop;
            if (drain !== undefined && captureSourced) {
              yield* drain.ledger.observe(
                options.runId,
                removalObservation({
                  basis,
                  reportsMissingAsLost: adapter.reportsMissingAsLost,
                  // Read only where the runtime reports from the evidence: every other runtime
                  // records `stopped` whatever the record says.
                  record:
                    basis === "missing" && adapter.reportsMissingAsLost === true
                      ? yield* drain.ledger.read(options.runId)
                      : { readable: false },
                  executor,
                  removed: "the runtime was removed",
                }),
              );
            }
            return stopOutcome("stopped");
          });

        // Decide, authorize and remove (decision 21): a removal voided before its runtime call
        // is decided again on the evidence as it now stands, never carried out on the old one.
        const decideAndRemove = (runtime: ExecutorRuntimeState, drainedNow: boolean) =>
          Effect.gen(function* () {
            let last: AuthorizedDeletion | undefined;
            for (let attempt = 0; attempt < REMOVAL_DECISION_ATTEMPTS; attempt += 1) {
              const decided = yield* decide(runtime, drainedNow);
              last = decided;
              if (!decided.decision.delete) {
                return {
                  removed: false as const,
                  reason: decided.decision.reason,
                  record: decided.record,
                  heldElsewhere: decided.heldElsewhere === true,
                };
              }
              const outcome = yield* removeRuntime(decided.decision.basis, decided.ticket);
              if (outcome !== "voided") {
                return { removed: true as const, outcome };
              }
            }
            return {
              removed: false as const,
              reason: "its removal was voided by newer evidence each time it was about to be made",
              record: last?.record ?? { readable: false as const },
              heldElsewhere: false,
            };
          });

        if (state !== "running") {
          // The executor ended (or is gone). An ended executor keeps its disk — a container's
          // writable layer, a Failed Pod's emptyDir — and sealantd exits 75 with its staging there
          // after an incomplete final flush, whether or not any drain of ours reached it first (a
          // plain `docker stop`, its own shutdown FINAL, a lost reply). Only evidence lets it go.
          const ended = yield* decideAndRemove(state, false);
          if (ended.removed) {
            return ended.outcome;
          }
          if (ended.heldElsewhere) {
            // Another path is removing it right now on its own authorization.
            return stopOutcome("busy");
          }
          const current = ended.record;
          // Said once, when it is first retained; recovery reports every attempt after that.
          if (drain === undefined) {
            yield* Effect.logError(
              `Workspace stop: run ${options.runId} (${adapterId} ${resourceId}): not saved · executor exited · kept · ${ended.reason}; this stop has no capture drain record to find evidence in.`,
            );
          } else if (!current.readable || current.entry?.retained === undefined) {
            yield* Effect.logError(
              `Workspace stop (${drain.label}): run ${options.runId} (${adapterId} ${resourceId}): not saved · executor exited · kept · ${ended.reason}. Its disk keeps the staged captures; the runtime is left in place and recovery is attempted.`,
            );
            yield* drain.ledger.markRetained(options.runId, `executor exited · ${ended.reason}`);
          }
          return stopOutcome("kept");
        }

        // LAST CHANCE to read rotated session credentials out of the container: the official CLIs
        // refresh claude/codex session files in-place, and an interactive/PTY workspace may never run
        // another exec job to sync them. Best-effort by construction (the helper never fails). It
        // runs BEFORE the drain: after a FINAL flush the daemon refuses exec for good, so a sync-back
        // after it would read nothing — and so it is skipped once a drain has reached the daemon. An
        // unaddressable runtime (e.g. Kubernetes without client TLS) is skipped.
        if (target !== undefined && drainedBefore?.lastProgressAt === undefined) {
          yield* syncBackWorkspaceCredentials({
            attemptId: options.runId,
            target,
            launchCredentialInjections: instance.launchCredentialInjections ?? [],
            credentialCipher: options.credentialCipher,
          });
        }

        // A removal the runtime was asked to make whose outcome nobody recorded (its issuer's hold
        // lapsed) is settled before anything is asked of the daemon (review 8 #7): issued again on
        // the evidence it was authorized on while that still stands, else given up — and only
        // then is the executor drained like any other.
        if (captureSourced && drain !== undefined && recorded?.removalIssued === true) {
          const settled = yield* decideAndRemove("running", false);
          if (settled.removed) {
            return settled.outcome;
          }
          if (settled.heldElsewhere) {
            return stopOutcome("busy");
          }
        }

        if (!captureSourced) {
          const running = yield* decideAndRemove("running", false);
          return running.removed ? running.outcome : stopOutcome("kept");
        }
        if (drain === undefined) {
          // Capture-sourced (or unknown) and running, with nothing here to drain it: kept.
          yield* Effect.logError(
            `Workspace stop: run ${options.runId} is capture-sourced (or its source is unknown) and this stop has no capture drain: not saved · kept. Only a stop that drains it may remove it.`,
          );
          return stopOutcome("kept");
        }

        // No loss of work product: a live capture-sourced runtime holds captures nowhere else until
        // the daemon confirms them saved. Drain first; a queue still moving defers the stop, one that
        // cannot be confirmed keeps the workspace. Nothing below runs unless the drain permits it.
        if (target === undefined) {
          // Nothing here can see the queue, and the runtime says the executor is up: keep it.
          yield* Effect.logError(
            `Workspace stop (${drain.label}): run ${options.runId} is capture-sourced but this worker cannot reach its daemon (${adapterId}): not saved · kept. Configure the worker's control reach for this runtime.`,
          );
          return stopOutcome("kept");
        }
        const outcome = yield* drainCaptureBeforeStop({
          runId: options.runId,
          target,
          ledger: drain.ledger,
          // The drain works under this stop's claim and leaves it held for the removal below.
          ...(claim === undefined ? {} : { claim }),
          settings: drain.settings,
          budgetMs: drain.budgetMs,
          label: drain.label,
          runtimeState: runtimeState(adapter, resourceId),
          ...(drain.opensWithStatus === true ? { opensWithStatus: true } : {}),
        });
        yield* drain.onPhase?.({ kind: "drain-ended", drain: outcome.kind }) ?? Effect.void;
        if (!drainPermitsStop(outcome)) {
          if (outcome.kind === "silent") {
            // Silent while the executor ended mid-drain: it is kept with its disk; record it.
            const ended = yield* runtimeState(adapter, resourceId);
            if (ended === "exited") {
              yield* drain.ledger.markRetained(
                options.runId,
                `executor exited · ${outcome.detail}`,
              );
            }
          }
          return stopOutcome(
            outcome.kind === "stalled" ||
              outcome.kind === "silent" ||
              outcome.kind === "unconfirmed"
              ? "kept"
              : outcome.kind === "busy"
                ? "busy"
                : "draining",
          );
        }
        const drained = yield* decideAndRemove(
          outcome.kind === "gone" ? "missing" : "running",
          outcome.kind === "drained",
        );
        if (drained.removed) {
          return drained.outcome;
        }
        if (drained.heldElsewhere) {
          return stopOutcome("busy");
        }
        yield* Effect.logError(
          `Workspace stop (${drain.label}): run ${options.runId}: the drain ended (${outcome.kind}) but nothing lets the executor go: not saved · kept · ${drained.reason}.`,
        );
        return stopOutcome("kept");
      }),
    );
  }

  // Already stopped, or never addressable: record the terminal state (idempotent) and settle.
  yield* runtimeInstances
    .markStopped({ runId: options.runId, stopReason: options.stopReason })
    .pipe(Effect.mapError(toWorkspaceStopProcessingError));
  yield* finishStop;
  return stopOutcome("stopped");
});
