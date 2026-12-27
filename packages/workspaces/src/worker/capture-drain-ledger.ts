/**
 * The worker's capture drain ledger: ownership and progress of every drain in
 * `workspace_capture_drains`, so the exclusion and the stall/silence clocks hold across every
 * worker process and survive a worker restart (`capture-drain.ts`). Each claim holds the lease
 * under its own token (`<owner>#<uuid>`), so two drains of one run never overlap even inside one
 * worker process, and neither can release the other's lease.
 */
import { randomUUID } from "node:crypto";

import {
  executorOriginFromStored,
  WorkspaceCaptureDrainRepo,
  type WorkspaceCaptureDrain,
  WorkspaceCaptureObservationRepo,
  WorkspaceCaptureDeletionRepo,
  WorkspaceCaptureRecoveryRepo,
} from "@sealant/db";
import { captureServices } from "@sealant/observability";
import { NonEmpty } from "@sealant/validators/schema";
import { Effect, Result, Schema } from "effect";

import type { CaptureFlushReport } from "../sealantd/runtime/service.js";
import {
  claimLeaseOwner,
  DELETION_HOLD_MS,
  type CaptureDrainEntry,
  type CaptureDrainLedger,
  type CaptureDrainObservation,
  type DeletionAuthorization,
  type IssuedDeletionSettlement,
} from "./capture-drain.js";

const storedRootStatusSchema = Schema.Struct({
  epoch: Schema.Finite,
  worktreeId: Schema.String,
  headN: Schema.optional(Schema.Finite),
  pending: Schema.Finite,
  stagedBytes: Schema.Finite,
  uploadedObjects: Schema.Finite,
  uploadedBytes: Schema.Finite,
  registered: Schema.Finite,
  fenced: Schema.Boolean,
  paused: Schema.Boolean,
  lastSnapUnixMs: Schema.optional(Schema.Finite),
  refused: Schema.Array(Schema.Literals(["small", "bulk"])).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  complete: Schema.optional(Schema.Boolean),
  incompleteReason: Schema.optional(Schema.String),
  pendingBytes: Schema.optional(Schema.Finite),
  pendingBulk: Schema.optional(Schema.Finite),
  unreadable: Schema.optional(Schema.Finite),
  carried: Schema.optional(Schema.Finite),
  unreadablePaths: Schema.optional(Schema.Array(Schema.String)),
  registerRefused: Schema.optional(Schema.String),
  registerRefusedN: Schema.optional(Schema.Finite),
  registerMissing: Schema.optional(Schema.Array(Schema.String)),
  registerRefusals: Schema.optional(Schema.Finite),
  repairing: Schema.optional(Schema.Boolean),
  bulkBuilding: Schema.optional(Schema.Boolean),
  snaps: Schema.optional(
    Schema.Array(
      Schema.Struct({
        class: Schema.Literals(["small", "bulk"]),
        snapsFailed: Schema.Finite,
        lastSnapError: Schema.optional(Schema.String),
        snapFailingSinceUnixMs: Schema.optional(Schema.Finite),
      }),
    ),
  ),
  lastSnapError: Schema.optional(Schema.String),
  snapFailingSinceUnixMs: Schema.optional(Schema.Finite),
  snapsFailed: Schema.optional(Schema.Finite),
  origin: Schema.optional(
    Schema.Struct({
      epoch: Schema.Finite,
      launch: NonEmpty,
      bootId: NonEmpty,
      bootGeneration: Schema.Finite,
      observation: Schema.Finite,
      headN: Schema.optional(Schema.Finite),
    }),
  ),
  overdue: Schema.optional(
    Schema.Struct({
      step: NonEmpty,
      startedUnixMs: Schema.Finite,
      runningMs: Schema.Finite,
      boundMs: Schema.Finite,
    }),
  ),
});

const storedStatusSchema = Schema.Struct({
  ...storedRootStatusSchema.fields,
  roots: Schema.optional(
    Schema.Array(
      Schema.Struct({ name: Schema.String, path: Schema.String, status: storedRootStatusSchema }),
    ),
  ),
});

/** A stored status back into a report; a row of an unknown shape reads as none. */
export const captureStatusFromStored = (stored: unknown): CaptureFlushReport | undefined => {
  const parsed = Schema.decodeUnknownResult(storedStatusSchema)(stored);
  return Result.isSuccess(parsed) ? parsed.success : undefined;
};

/** The unsaved answers no later one covers (review 9 #4); one that cannot be read is flagged. */
const unsavedFromRow = (
  row: WorkspaceCaptureDrain,
): Pick<CaptureDrainEntry, "unsaved" | "unsavedUnreadable"> => {
  const members = row.unsavedStatuses.map((member) => captureStatusFromStored(member.status));
  const unsaved = members.filter((status): status is CaptureFlushReport => status !== undefined);
  return {
    ...(unsaved.length === 0 ? {} : { unsaved }),
    ...(unsaved.length < members.length ? { unsavedUnreadable: true } : {}),
  };
};

const entryFromRow = (row: WorkspaceCaptureDrain): CaptureDrainEntry => ({
  lastProgressAt: row.lastProgressAt?.getTime(),
  last: captureStatusFromStored(row.lastStatus),
  lastAtMs: row.lastStatusAt?.getTime(),
  lastUnreadable: row.lastStatus !== null && captureStatusFromStored(row.lastStatus) === undefined,
  ...unsavedFromRow(row),
  evidenceVersion: row.evidenceVersion,
  observationsInFlight: Object.keys(row.observationFences).length,
  ...(row.deletionState === "deleting-issued" ? { removalIssued: true } : {}),
  unreachableSince: row.unreachableSince?.getTime(),
  keptLogged: row.keptLogged,
  silentLogged: row.silentLogged,
  ...(row.discardRequestedAt === null
    ? {}
    : {
        discardRequested: {
          atMs: row.discardRequestedAt.getTime(),
          by: row.discardRequestedBy ?? "unknown",
        },
      }),
  ...(row.completionExecutorId === null ||
  row.completionEpoch === null ||
  row.completionCaptureN === null ||
  row.completionAttestedAt === null
    ? {}
    : {
        completionAttested: {
          executorId: row.completionExecutorId,
          epoch: row.completionEpoch,
          captureN: row.completionCaptureN,
          sealedAtMs: row.completionSealedAt?.getTime(),
          ...(executorOriginFromStored(row.completionOrigin) === undefined
            ? {}
            : { origin: executorOriginFromStored(row.completionOrigin) }),
          atMs: row.completionAttestedAt.getTime(),
          by: row.completionAttestedBy ?? "unknown",
        },
      }),
  ...(row.retainedAt === null
    ? {}
    : {
        retained: {
          atMs: row.retainedAt.getTime(),
          reason: row.retainedReason ?? "not recorded",
          recoveryAttempts: row.recoveryAttempts,
          nextRecoveryAtMs: row.nextRecoveryAt?.getTime(),
          lastRecoveryError: row.lastRecoveryError ?? undefined,
        },
      }),
});

/** A status as the drain record stores it (`workspace_capture_drains.last_status`). */
export const storedCaptureStatus = (
  status: CaptureFlushReport,
): Readonly<Record<string, unknown>> => ({
  ...status,
  refused: [...status.refused],
});

export interface DatabaseCaptureDrainLedgerOptions {
  /** This worker's identity on the lease (`WORKER_ID` plus a per-process suffix). */
  readonly owner: string;
  /** How long a claim lasts without renewal. */
  readonly leaseMs: number;
  /** How long a removal's hold lasts without renewal. Default `DELETION_HOLD_MS` (tests shorten it). */
  readonly deletionHoldMs?: number;
}

/** The repositories the ledger records drains, observations, removals and recoveries in. */
export type CaptureDrainRepos =
  | WorkspaceCaptureDrainRepo
  | WorkspaceCaptureObservationRepo
  | WorkspaceCaptureDeletionRepo
  | WorkspaceCaptureRecoveryRepo;

/**
 * The ledger over `workspace_capture_drains`, on the repositories of the graph that builds it;
 * every repository failure is logged and fails safe.
 */
export const databaseCaptureDrainLedger = (
  options: DatabaseCaptureDrainLedgerOptions,
): Effect.Effect<CaptureDrainLedger, never, CaptureDrainRepos> =>
  Effect.map(captureServices<CaptureDrainRepos>(), (repos) =>
    captureDrainLedgerFromRepo(
      {
        owner: options.owner,
        leaseMs: options.leaseMs,
        ...(options.deletionHoldMs === undefined ? {} : { deletionHoldMs: options.deletionHoldMs }),
      },
      (effect) => Effect.provideContext(effect, repos),
    ),
  );

/**
 * The ledger over any `WorkspaceCaptureDrainRepo` (the database one, or a test double): `run`
 * provides the repo to each call.
 *
 * Each call fails safe on the repository's typed error: it is logged, and the call answers what
 * keeps the executor and its work (not claimed, not authorized, not recorded). A defect is a bug,
 * not an answer the ledger planned for: it is not caught here, and fails the pass that made the
 * call, so it is never mistaken for one of those outcomes.
 */
export const captureDrainLedgerFromRepo = (
  options: {
    readonly owner: string;
    readonly leaseMs: number;
    readonly deletionHoldMs?: number;
  },
  run: <A, E>(effect: Effect.Effect<A, E, CaptureDrainRepos>) => Effect.Effect<A, E>,
): CaptureDrainLedger => ({
  claim: (runId) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureDrainRepo;
        const token = randomUUID();
        const row = yield* repo.claimLease({
          runId,
          owner: claimLeaseOwner(options.owner, token),
          leaseMs: options.leaseMs,
        });
        return row === undefined ? undefined : { entry: entryFromRow(row), token };
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: claiming run ${runId} failed; treated as held elsewhere (nothing is stopped).`,
          error,
        ).pipe(Effect.as(undefined)),
      ),
    ),

  save: (runId, token, entry, observation: CaptureDrainObservation | undefined) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureDrainRepo;
        const row = yield* repo.recordProgress({
          runId,
          owner: claimLeaseOwner(options.owner, token),
          leaseMs: options.leaseMs,
          progress: {
            lastProgressAt:
              entry.lastProgressAt === undefined ? null : new Date(entry.lastProgressAt),
            unreachableSince:
              entry.unreachableSince === undefined ? null : new Date(entry.unreachableSince),
            keptLogged: entry.keptLogged,
            silentLogged: entry.silentLogged,
            ...(observation === undefined
              ? {}
              : {
                  state: observation.state,
                  detail: observation.detail ?? null,
                  observedAt: new Date(),
                }),
          },
        });
        return row !== undefined;
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: recording progress of run ${runId} failed; giving the drain up for this sweep.`,
          error,
        ).pipe(Effect.as(false)),
      ),
    ),

  read: (runId) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureDrainRepo;
        const row = yield* repo.getByRunId(runId);
        return {
          readable: true as const,
          entry: row === undefined ? undefined : entryFromRow(row),
        };
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: reading run ${runId}'s drain failed; nothing in it is known (no completion, attestation or discard counts).`,
          error,
        ).pipe(Effect.as({ readable: false as const })),
      ),
    ),

  openObservation: (runId, ttlMs) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureObservationRepo;
        const token = randomUUID();
        const opened = yield* repo.openObservation({ runId, token, ttlMs });
        if ("refused" in opened) {
          yield* Effect.logInfo(
            opened.refused === "deleting"
              ? `Capture drain: run ${runId}'s executor is being removed on the evidence its removal was authorized on; nothing more is asked of its daemon.`
              : `Capture drain: run ${runId}'s executor was removed; nothing is asked of its daemon.`,
          );
          return undefined;
        }
        return { token };
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: marking an observation of run ${runId}'s executor in flight failed; nothing is asked of its daemon.`,
          error,
        ).pipe(Effect.as(undefined)),
      ),
    ),

  closeObservation: (runId, fence) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureObservationRepo;
        yield* repo.closeObservation({ runId, token: fence.token });
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: resolving an observation of run ${runId}'s executor that received nothing failed; it stays in flight until a later observation resolves it.`,
          error,
        ),
      ),
    ),

  endObservation: (runId, fence) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureObservationRepo;
        yield* repo.endObservation({ runId, token: fence.token });
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: ending an observation of run ${runId}'s executor whose answer could not be recorded failed; it stays in flight until it lapses and a later observation resolves it.`,
          error,
        ),
      ),
    ),

  recordStatus: (runId, status, atMs, fence) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureObservationRepo;
        yield* repo.recordStatus({
          runId,
          status: storedCaptureStatus(status),
          observedAt: new Date(atMs),
          ...(fence === undefined ? {} : { fence: fence.token }),
        });
        return true;
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logError(
          `Capture drain: recording a status read from run ${runId}'s executor failed; its observation stays unresolved, so nothing sealant holds of the executor counts as current until a later one is recorded.`,
          error,
        ).pipe(Effect.as(false)),
      ),
    ),

  authorizeDeletion: (runId, evidenceVersion, recovery) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureDeletionRepo;
        const token = randomUUID();
        const outcome = yield* repo.authorizeDeletion({
          runId,
          evidenceVersion,
          token,
          leaseMs: options.deletionHoldMs ?? DELETION_HOLD_MS,
          ...(recovery === undefined ? {} : { recoveryToken: recovery.token }),
        });
        return outcome === "authorized"
          ? ({ kind: "authorized", ticket: { token } } satisfies DeletionAuthorization)
          : ({ kind: outcome } satisfies DeletionAuthorization);
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: authorizing the removal of run ${runId}'s executor failed; it is not removed.`,
          error,
        ).pipe(Effect.as({ kind: "changed" } satisfies DeletionAuthorization)),
      ),
    ),

  confirmDeletion: (runId, ticket) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureDeletionRepo;
        return yield* repo.confirmDeletion({
          runId,
          token: ticket.token,
          leaseMs: options.deletionHoldMs ?? DELETION_HOLD_MS,
        });
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: re-checking the removal of run ${runId}'s executor failed; it is not removed now.`,
          error,
        ).pipe(Effect.as(false)),
      ),
    ),

  issueDeletion: (runId, ticket) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureDeletionRepo;
        return yield* repo.issueDeletion({
          runId,
          token: ticket.token,
          leaseMs: options.deletionHoldMs ?? DELETION_HOLD_MS,
        });
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: re-checking the removal of run ${runId}'s executor failed; the runtime is not asked to remove it now.`,
          error,
        ).pipe(Effect.as(false)),
      ),
    ),

  reconcileIssuedDeletion: (runId, runtime, fenceMs, reauthorizedVersion) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureDeletionRepo;
        const token = randomUUID();
        const outcome = yield* repo.reconcileIssuedDeletion({
          runId,
          runtime,
          token,
          leaseMs: options.deletionHoldMs ?? DELETION_HOLD_MS,
          ...(fenceMs === undefined ? {} : { fenceMs }),
          ...(reauthorizedVersion === undefined ? {} : { reauthorizedVersion }),
        });
        return outcome === "reissue"
          ? ({ kind: "reissue", ticket: { token } } satisfies IssuedDeletionSettlement)
          : ({ kind: outcome } satisfies IssuedDeletionSettlement);
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: settling the issued removal of run ${runId}'s executor failed; it stays issued and the executor is kept.`,
          error,
        ).pipe(Effect.as({ kind: "unknown" } satisfies IssuedDeletionSettlement)),
      ),
    ),

  completeDeletion: (runId, ticket) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureDeletionRepo;
        const held = yield* repo.completeDeletion({ runId, token: ticket.token });
        if (!held) {
          yield* Effect.logError(
            `Capture drain: run ${runId}'s executor was removed after its removal's hold was lost (it was taken over or given up meanwhile); recorded deleted.`,
          );
        }
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logError(
          `Capture drain: recording that run ${runId}'s executor was removed failed; its removal stays issued until the runtime is inspected and it is settled.`,
          error,
        ),
      ),
    ),

  releaseDeletion: (runId, ticket) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureDeletionRepo;
        yield* repo.releaseDeletion({ runId, token: ticket.token });
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: giving up the removal of run ${runId}'s executor failed; it lapses on its own.`,
          error,
        ),
      ),
    ),

  lapseIssuedDeletion: (runId, ticket) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureDeletionRepo;
        yield* repo.lapseIssuedDeletion({ runId, token: ticket.token });
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: ending the hold of run ${runId}'s issued removal failed; it stays issued and its hold lapses on its own.`,
          error,
        ),
      ),
    ),

  claimRecovery: (runId, leaseMs) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureRecoveryRepo;
        const token = randomUUID();
        const claimed = yield* repo.claimRecovery({ runId, token, leaseMs });
        return claimed ? { token } : undefined;
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Executor recovery: claiming the recovery of run ${runId}'s retained executor failed; nothing is started this time.`,
          error,
        ).pipe(Effect.as(undefined)),
      ),
    ),

  releaseRecovery: (runId, ticket) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureRecoveryRepo;
        yield* repo.releaseRecovery({ runId, token: ticket.token });
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Executor recovery: releasing the recovery of run ${runId}'s retained executor failed; it lapses on its own.`,
          error,
        ),
      ),
    ),

  admitRecovery: (runId, recovery) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureRecoveryRepo;
        return yield* repo.admitRecovery({ runId, recoveryToken: recovery.token });
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: checking whether run ${runId}'s executor is being removed failed; it is not started.`,
          error,
        ).pipe(Effect.as("unknown" as const)),
      ),
    ),

  markRetained: (runId, reason) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureRecoveryRepo;
        yield* repo.markRetained({ runId, reason });
        return true;
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logError(
          `Capture drain: recording run ${runId}'s executor as retained failed (not recorded); the executor is kept, and nothing that depends on the record is written.`,
          error,
        ).pipe(Effect.as(false)),
      ),
    ),

  observe: (runId, observation) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureObservationRepo;
        yield* repo.recordObservation({
          runId,
          state: observation.state,
          detail: observation.detail ?? null,
        });
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: recording "${observation.state}" for run ${runId} failed.`,
          error,
        ),
      ),
    ),

  release: (runId, token) =>
    run(
      Effect.gen(function* () {
        const repo = yield* WorkspaceCaptureDrainRepo;
        yield* repo.releaseLease({ runId, owner: claimLeaseOwner(options.owner, token) });
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Capture drain: releasing run ${runId} failed; its lease expires on its own.`,
          error,
        ),
      ),
    ),
});
