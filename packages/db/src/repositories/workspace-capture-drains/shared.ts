/**
 * What the capture drain repositories share: the ledger's contract, its record and errors, and
 * the columns more than one of them writes.
 */
import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

import type { DB } from "../../client/service.js";
import {
  workspaceCaptureDrains,
  type WorkspaceCaptureDeletionRequest,
  type WorkspaceCaptureDrainState,
} from "../../schema.js";

export const workspaceCaptureDrainRepoOperationSchema = Schema.Literals([
  "claimLease",
  "recordProgress",
  "releaseLease",
  "getByRunId",
  "listByRunIds",
  "recordSchedule",
  "recordObservation",
  "recordStatus",
  "requestDiscard",
  "attestCompletion",
  "markRetained",
  "listRetainedDue",
  "recordRecoveryAttempt",
  "claimRecovery",
  "releaseRecovery",
  "requestRecovery",
  "storeCaptureToken",
  "openObservation",
  "closeObservation",
  "endObservation",
  "authorizeDeletion",
  "confirmDeletion",
  "issueDeletion",
  "reconcileIssuedDeletion",
  "completeDeletion",
  "releaseDeletion",
  "lapseIssuedDeletion",
  "admitRecovery",
]);

export type WorkspaceCaptureDrainRepoOperation =
  typeof workspaceCaptureDrainRepoOperationSchema.Type;

export class WorkspaceCaptureDrainRepoUnexpectedError extends Schema.TaggedError<WorkspaceCaptureDrainRepoUnexpectedError>()(
  "WorkspaceCaptureDrainRepoUnexpectedError",
  {
    operation: workspaceCaptureDrainRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type WorkspaceCaptureDrainRepoError = WorkspaceCaptureDrainRepoUnexpectedError;

export const withRepoError = <A, E>(
  operation: WorkspaceCaptureDrainRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, WorkspaceCaptureDrainRepoError> =>
  effect.pipe(
    Effect.mapError((cause) =>
      cause instanceof WorkspaceCaptureDrainRepoUnexpectedError
        ? cause
        : new WorkspaceCaptureDrainRepoUnexpectedError({
            operation,
            message: cause instanceof Error ? cause.message : `${operation} failed.`,
            cause,
          }),
    ),
  );

/**
 * The drain's progress and observation, written together on every drain iteration. The statuses
 * it reads are not part of it: every status is recorded as it is received (`recordStatus`), under
 * the observation fence opened before it was asked for.
 */
export interface WorkspaceCaptureDrainProgress {
  readonly state?: WorkspaceCaptureDrainState;
  readonly detail?: string | null;
  readonly lastProgressAt?: Date | null;
  readonly unreachableSince?: Date | null;
  readonly keptLogged?: boolean;
  readonly silentLogged?: boolean;
  readonly observedAt?: Date;
}

export interface WorkspaceCaptureDrainSchedule {
  readonly preservationStartsAt: Date | null;
  readonly uploadBytesPerSecond?: number | null;
  readonly uploadSampleBytes?: number | null;
  readonly uploadSampledAt?: Date | null;
  /** The sample's `pendingBytes` (null: the daemon did not report it). */
  readonly uploadSamplePendingBytes?: number | null;
}

export const leaseExpiry = (leaseMs: number) =>
  sql`now() + (${Math.max(0, Math.round(leaseMs))} * interval '1 millisecond')`;

/** The columns of no removal: what voiding or releasing one writes. */
export const NO_DELETION = {
  deletionState: null,
  deletionToken: null,
  deletionEvidenceVersion: null,
  deletionAuthorizedAt: null,
  deletionExpiresAt: null,
  deletionIssuedAt: null,
  deletionRequests: [],
} as const;

/** The removal state under the row lock, with whether its hold is still live (database clock). */
export const deletionColumns = {
  deletionState: workspaceCaptureDrains.deletionState,
  deletionToken: workspaceCaptureDrains.deletionToken,
  deletionEvidenceVersion: workspaceCaptureDrains.deletionEvidenceVersion,
  deletionLive: sql<boolean>`coalesce(${workspaceCaptureDrains.deletionExpiresAt} > now(), false)`,
};

/**
 * The version of the ledger contract this writer keeps (`sealant.capture_ledger`). The table's
 * trigger (`workspace_capture_drains_invariants`) trusts exactly this value and treats every other
 * one, unset or older, as a writer from before the contract.
 *
 * **Bump it whenever the contract changes** — a new invariant, a new column a writer must keep
 * (e.g. `deletion_requests`), a changed transition — in the same change as a migration that
 * recreates the trigger to trust only the new value. Otherwise the previous release, still running
 * in a rolling deploy, carries the same marker and bypasses the guards it does not implement
 * (review 12 #3: the review 11 writer marked '1' and released an issued removal over a request of
 * unknown outcome). History: '1' review 10 (unsaved answers, issued removals, recovery claims);
 * '2' review 12 (per-request removal outcomes, review 11 #3); '3' Boat custody and retention;
 * '4' Boat custody removed (the ledger keeps contract 2's invariants and nothing else, and a '3'
 * writer, which still believes in custody roots, is no longer trusted).
 */
export const CAPTURE_LEDGER_CONTRACT = "4";

/**
 * Mark the transaction as a writer that keeps the ledger's invariants itself (review 10, decision
 * 32): `unsaved_statuses`, an issued removal until each of its requests' outcome is known, the
 * evidence behind every removal request, recovery claims. The table's trigger keeps them for every
 * write NOT marked with {@link CAPTURE_LEDGER_CONTRACT} — a sealant process from before them, still
 * running in a rolling deploy — and, for marked writes too, refuses to end an issued removal while
 * a request of it has an unknown outcome. Local to the transaction.
 */
export const markCurrentWriter = (tx: Pick<DB, "execute">) =>
  tx.execute(sql`SELECT set_config('sealant.capture_ledger', ${CAPTURE_LEDGER_CONTRACT}, true)`);

/** The run's recovery claim, with whether it is still live (database clock). */
export const recoveryClaimColumns = {
  recoveryLeaseToken: workspaceCaptureDrains.recoveryLeaseToken,
  recoveryLive: sql<boolean>`coalesce(${workspaceCaptureDrains.recoveryLeaseUntil} > now(), false)`,
};

/** The removal state, the evidence version and the fences (select under the row lock). */
export const lockedDeletionColumns = {
  evidenceVersion: workspaceCaptureDrains.evidenceVersion,
  observationFences: workspaceCaptureDrains.observationFences,
  ...deletionColumns,
};

/** The evidence a removal was authorized on is still the current version, none in flight. */
export const deletionEvidenceCurrent = (current: {
  readonly evidenceVersion: number;
  readonly deletionEvidenceVersion: number | null;
  readonly observationFences: Readonly<Record<string, unknown>>;
}): boolean =>
  current.deletionEvidenceVersion === current.evidenceVersion &&
  Object.keys(current.observationFences).length === 0;

/** The database's clock now, in microseconds since the epoch (`deletion_requests.issuedAt`). */
export const nowMicroseconds = sql<string>`(extract(epoch FROM now()) * 1000000)::bigint::text`;

/**
 * The requests of a removal with `token`'s own marked `outcome` (review 11 #3): a request settled
 * already keeps the outcome it has.
 */
export const settleRequest = (
  requests: readonly WorkspaceCaptureDeletionRequest[],
  token: string,
  outcome: "refused" | "done",
): readonly WorkspaceCaptureDeletionRequest[] =>
  requests.map((request) =>
    request.id === token && request.outcome === "unknown" ? { ...request, outcome } : request,
  );

/** A database instant in microseconds, as read (`::bigint::text`); `null` when unknown. */
export const microseconds = (value: string | null): number | null =>
  value === null ? null : Number(value);

export const progressColumns = (progress: WorkspaceCaptureDrainProgress) => ({
  ...(progress.state === undefined ? {} : { state: progress.state }),
  ...(progress.detail === undefined ? {} : { detail: progress.detail }),
  ...(progress.lastProgressAt === undefined ? {} : { lastProgressAt: progress.lastProgressAt }),
  ...(progress.unreachableSince === undefined
    ? {}
    : { unreachableSince: progress.unreachableSince }),
  ...(progress.keptLogged === undefined ? {} : { keptLogged: progress.keptLogged }),
  ...(progress.silentLogged === undefined ? {} : { silentLogged: progress.silentLogged }),
  ...(progress.observedAt === undefined ? {} : { observedAt: progress.observedAt }),
});
