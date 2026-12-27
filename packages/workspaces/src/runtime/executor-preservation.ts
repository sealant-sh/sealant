/**
 * The ONE preservation policy for deleting an executor (sealantd ADR-0015: a capture-sourced
 * executor's disk holds work that exists nowhere else until its daemon has saved it). Every path
 * that can remove an executor or its disk asks `decideExecutorDeletion` first: the planned stop,
 * the exit reconciler, the Kubernetes orphan sweep, launch adoption / redelivery / readiness
 * cleanup in every adapter, the retained-launch and deadline sweeps, and recovery.
 *
 * It fails closed. An executor that is capture-sourced — or whose source nothing records, which
 * the callers resolve to capture-sourced — may be deleted only on one of:
 *
 *  - **observed complete**: sealant itself read `complete: true` from THIS executor's daemon (the
 *    drain ledger's last status: the daemon quiesced every writer, snapshotted both classes and
 *    registered everything);
 *  - **attested complete**: the control plane that owns the store attested, on the stop request,
 *    a sealed FINAL of THIS executor (`completion: { executorId, epoch, captureN, sealedAt }`,
 *    the id matching the run's executor, and nothing sealant observed from it since contradicting
 *    it: `attestationCoversExecutor`). Evidence for an executor that ENDED: a running one is
 *    drained first, whatever is on record;
 *  - **discarded**: the owner's explicit, audited discard (`stop({ discardUnsaved: true })`);
 *  - **missing**: the runtime positively reports nothing of the executor is left (there is no
 *    disk to keep; removing the siblings loses nothing).
 *
 * A RUNNING executor (or one whose state is unknown) goes only on a discard or on a drain the
 * caller just ran that read its final flush complete (`drainedNow`): recorded evidence is about
 * the executor as it was, and it may have written since.
 *
 * Everything else is retained: a running executor (drain it first), an exited one with its disk
 * (sealantd exits 75 after an incomplete final flush; a plain `docker stop`, a lost FINAL reply,
 * a worker that died before recording what it saw — none of them is evidence), an executor whose
 * state is unknown, and one whose drain ledger could not be read.
 */

import {
  compareExecutorOrigins,
  storedStatusComplete,
  storedStatusOrigin,
  type ExecutorOrigin,
} from "@sealant/db";

/** What the runtime positively reports of the executor; `unknown` when it cannot say. */
export type ExecutorRuntimeState = "running" | "exited" | "missing" | "unknown";

export interface ExecutorDeletionEvidence {
  /** Whether the executor boots from a capture source (unknown resolves to `true` upstream). */
  readonly captureSourced: boolean;
  readonly runtime: ExecutorRuntimeState;
  /**
   * sealant read `complete: true` from this executor's daemon (the drain record). Counts only for
   * an executor that ENDED: a running one may have written since.
   */
  readonly observedComplete?: boolean;
  /**
   * The control plane attested a sealed FINAL of this executor (already matched to it and
   * weighed against sealant's own observations). Counts only for an executor that ENDED.
   */
  readonly attestedComplete?: boolean;
  /**
   * A drain the caller has just run reached this executor's daemon and read its final flush
   * `complete` (it stopped every writer, snapshotted both classes and registered everything).
   * The one evidence that lets a RUNNING executor go.
   */
  readonly drainedNow?: boolean;
  /** The owner discarded this run's unsaved captures (audited). */
  readonly discarded?: boolean;
  /** The drain ledger could not be read: nothing above is known. */
  readonly ledgerUnreadable?: boolean;
}

export type ExecutorDeletionBasis =
  | "not-capture"
  | "missing"
  | "observed-complete"
  | "attested-complete"
  | "discarded"
  /**
   * Its recovery found nothing to save: its recovery boot exited 76 (it never materialized a
   * capture, so no user code ran on it: capture starts before any), or no daemon was ever started
   * on it (Boat: no launch was pushed to its VM, or its agent recorded none on the boot it was
   * bound on). Only the recovery sweep gives it, from the runtime's own answer
   * (`RuntimeAdapterRecoverResult` `nothing-to-save`).
   */
  | "nothing-to-save"
  /**
   * A removal of it was issued earlier on recorded evidence, its outcome was never recorded, and
   * the runtime still has the executor while that evidence still stands (review 8 #7): the
   * removal is issued again. Only `authorizedDeletion` gives it, when it settles such a removal.
   */
  | "issued-before";

export type ExecutorDeletionDecision =
  | { readonly delete: true; readonly basis: ExecutorDeletionBasis }
  | { readonly delete: false; readonly reason: string };

/** Whether the executor (and its disk) may be deleted now, and why. Pure; never throws. */
export const decideExecutorDeletion = (
  evidence: ExecutorDeletionEvidence,
): ExecutorDeletionDecision => {
  if (!evidence.captureSourced) {
    return { delete: true, basis: "not-capture" };
  }
  if (evidence.discarded === true) {
    return { delete: true, basis: "discarded" };
  }
  if (evidence.drainedNow === true) {
    return { delete: true, basis: "observed-complete" };
  }
  // Recorded evidence (an earlier complete flush, an attestation) is about the executor as it
  // was: it lets go only one that has ENDED since. A running (or unknown) executor may have
  // written after it, so only a drain now lets it go, whatever is on record (review 4 #1).
  const ended = evidence.runtime === "exited" || evidence.runtime === "missing";
  if (ended && evidence.observedComplete === true) {
    return { delete: true, basis: "observed-complete" };
  }
  if (ended && evidence.attestedComplete === true) {
    return { delete: true, basis: "attested-complete" };
  }
  if (evidence.runtime === "missing") {
    return { delete: true, basis: "missing" };
  }
  const unknownLedger =
    evidence.ledgerUnreadable === true ? "; its drain record could not be read" : "";
  switch (evidence.runtime) {
    case "running":
      return {
        delete: false,
        reason: `the executor is running and its work is not confirmed saved by a drain of it${unknownLedger}`,
      };
    case "exited":
      return {
        delete: false,
        reason: `the executor ended and its disk holds work not confirmed saved (no complete final flush observed, attested or discarded)${unknownLedger}`,
      };
    case "unknown":
      return {
        delete: false,
        reason: `the runtime cannot say whether the executor or its disk remains${unknownLedger}`,
      };
  }
};

/**
 * The control plane's attestation that a sealed FINAL of an executor is in its store: the
 * executor it names, the lease epoch the seal was made under, the chain position of the sealed
 * capture, and when the store recorded the seal. Carried on the stop request (`completion`).
 */
export interface CompletionAttestation {
  readonly executorId: string;
  readonly epoch: number;
  readonly captureN: number;
  /**
   * When the store recorded the seal (Unix ms): display only, never compared with sealant's clock.
   */
  readonly sealedAtMs?: number | undefined;
  /**
   * Where in the executor's own history the seal was made (sealantd stamps it; decision 17): the
   * one thing that orders the seal against an observation of the same capture.
   */
  readonly origin?: ExecutorOrigin | undefined;
}

/** What names one executor: the run that launched it and the runtime's own identifiers. */
export interface ExecutorIdentity {
  readonly runId: string;
  readonly resourceId: string | null;
  readonly reference: string | null;
}

/**
 * sealant's own latest observation of the executor's daemon (the drain ledger's last status): its
 * lease epoch, the chain position of its newest capture, whether it was a complete final flush,
 * and where in the executor's history it was made (`origin`). `unreadable`: a status is stored
 * but cannot be read.
 */
export type ObservedCapture =
  | {
      readonly readable: true;
      readonly epoch: number;
      readonly headN?: number | undefined;
      /** `complete: true` and no reason it is not (the one saved answer). */
      readonly complete: boolean;
      /** Why it is not complete, as the daemon said (for the reason a stale attestation gets). */
      readonly incompleteReason?: string | undefined;
      /** When sealant read it (Unix ms, the reader's clock): display only, it orders nothing. */
      readonly atMs?: number | undefined;
      /** Where in the executor's own history it was made, when the daemon stamped it. */
      readonly origin?: ExecutorOrigin | undefined;
      /** The session's repositories it says are not saved (sealantd ADR-0016), by name. */
      readonly unsavedRepositories?: readonly string[] | undefined;
    }
  | { readonly readable: false };

/**
 * The repositories a status's `roots` say are not saved, by name. A path that holds something other than a
 * repository has no work of its own (the main root captures what is there), so it is not one.
 */
export const unsavedRepositoriesOf = (roots: unknown): readonly string[] => {
  if (!Array.isArray(roots)) {
    return [];
  }
  return roots.flatMap((root: unknown) => {
    if (typeof root !== "object" || root === null || !("name" in root) || !("status" in root)) {
      return [];
    }
    const { name, status } = root;
    if (typeof name !== "string" || name === "") {
      return [];
    }
    const reason =
      typeof status === "object" && status !== null && "incompleteReason" in status
        ? status.incompleteReason
        : undefined;
    return storedStatusComplete(status) || reason === "not_a_repository" ? [] : [name];
  });
};

/**
 * sealant's observation from a stored drain status (`workspace_capture_drains.last_status`) and
 * when it was read. `undefined` when none is stored; `{ readable: false }` when one is stored but
 * has no numeric epoch (it cannot be compared with anything, so nothing may override it).
 */
export const observedCaptureFromStored = (
  stored: Readonly<Record<string, unknown>> | null | undefined,
  atMs: number | undefined,
): ObservedCapture | undefined => {
  if (stored === null || stored === undefined) {
    return undefined;
  }
  const epoch = stored["epoch"];
  if (typeof epoch !== "number") {
    return { readable: false };
  }
  const headN = stored["headN"];
  const incompleteReason = stored["incompleteReason"];
  const unsavedRepositories = unsavedRepositoriesOf(stored["roots"]);
  return {
    readable: true,
    epoch,
    ...(typeof headN === "number" ? { headN } : {}),
    complete: stored["complete"] === true && incompleteReason === undefined,
    ...(typeof incompleteReason === "string" ? { incompleteReason } : {}),
    ...(atMs === undefined ? {} : { atMs }),
    ...(storedStatusOrigin(stored) === undefined ? {} : { origin: storedStatusOrigin(stored) }),
    ...(unsavedRepositories.length === 0 ? {} : { unsavedRepositories }),
  };
};

/**
 * Whether an attestation is about THIS executor AND is not older than what sealant itself last
 * observed of it (review 4 #1: received evidence beats stored evidence).
 *
 *  - Identity: its `executorId` is the run id, the runtime resource id or the runtime reference
 *    of the executor (`workspace.details().runtime.resourceId` is the one a client sees).
 *  - Epoch: not older than the last epoch sealant observed from the executor's daemon (a seal from
 *    an earlier lease does not cover later work).
 *  - Freshness, in the same epoch: sealant's latest observation that is NOT a complete final flush
 *    (pending work, `changed`, `unreadable`, `snapshot-failed`, anything but `complete`) revokes
 *    the seal unless it provably came before it, by the executor's own history: its head was
 *    still short of the sealed capture (`headN < captureN`), or its executor-origin position is
 *    before the seal's (decision 17). An observation whose head is past the sealed capture revokes
 *    it whatever it says. Clocks order nothing (review 6 #6): an observation and a seal that no
 *    position orders are contradictory, and the seal does not stand. A stored observation sealant
 *    cannot read revokes it too (fail closed).
 *  - Repositories: a seal names the main worktree's capture, and each repository of the session
 *    seals a chain of its own (sealantd ADR-0016). While sealant's latest observation says a
 *    repository is not saved, no seal of the main worktree covers the executor, whatever its epoch
 *    or position: only a complete final flush does.
 *
 * A seal stands in for a LOST answer, never for a received one that said the work is not saved.
 */
export const attestationCoversExecutor = (
  attestation: CompletionAttestation,
  executor: ExecutorIdentity,
  observed: ObservedCapture | undefined,
): { readonly covers: true } | { readonly covers: false; readonly reason: string } => {
  const ids = [executor.runId, executor.resourceId, executor.reference].filter(
    (id): id is string => id !== null && id.length > 0,
  );
  if (!ids.includes(attestation.executorId)) {
    return {
      covers: false,
      reason: `the attestation names executor ${attestation.executorId}, not this run's executor (${ids.join(", ")})`,
    };
  }
  if (observed === undefined) {
    return { covers: true };
  }
  if (!observed.readable) {
    return {
      covers: false,
      reason:
        "sealant's last observation of the executor's daemon cannot be read, so the attestation cannot be shown to follow it",
    };
  }
  if (observed.unsavedRepositories !== undefined && observed.unsavedRepositories.length > 0) {
    return {
      covers: false,
      reason: `the executor last reported work not saved in ${observed.unsavedRepositories.join(", ")}, and the attestation names only the main worktree's capture`,
    };
  }
  if (attestation.epoch < observed.epoch) {
    return {
      covers: false,
      reason: `the attestation is for epoch ${String(attestation.epoch)}, older than epoch ${String(observed.epoch)} the executor last reported`,
    };
  }
  if (attestation.epoch > observed.epoch) {
    return { covers: true };
  }
  const n = String(attestation.captureN);
  if (observed.headN !== undefined && observed.headN > attestation.captureN) {
    return {
      covers: false,
      reason: `the executor last reported capture ${String(observed.headN)}, past the attested capture ${n}: the seal does not cover what came after it`,
    };
  }
  if (observed.complete) {
    return { covers: true };
  }
  if (observed.headN !== undefined && observed.headN < attestation.captureN) {
    // sealant's incomplete observation was made while the head was still short of the sealed
    // capture: the seal came after it.
    return { covers: true };
  }
  const said = `not saved${
    observed.incompleteReason === undefined ? "" : ` (${observed.incompleteReason})`
  }`;
  const order = compareExecutorOrigins(observed.origin, attestation.origin);
  if (order === "before") {
    // The executor made that answer before it made the seal.
    return { covers: true };
  }
  return {
    covers: false,
    reason:
      order === "incomparable"
        ? `the executor last reported its work ${said} at capture ${String(observed.headN ?? "unknown")}, and nothing in the executor's own history (its origin position) shows the seal of capture ${n} came after that`
        : `the executor reported its work ${said} at or after the seal of capture ${n}, by its own history: a newer observation revokes an older seal`,
  };
};

/**
 * `attestationCoversExecutor` over sealant's latest observation AND every unsaved answer on record
 * that no later one covers (review 9 #4, decision 25): a seal stands only when it covers all of
 * them. The first one it does not cover answers.
 */
export const attestationCoversObservations = (
  attestation: CompletionAttestation,
  executor: ExecutorIdentity,
  observed: ObservedCapture | undefined,
  unsaved: readonly (ObservedCapture | undefined)[],
): { readonly covers: true } | { readonly covers: false; readonly reason: string } => {
  for (const each of [observed, ...unsaved]) {
    const covers = attestationCoversExecutor(attestation, executor, each);
    if (!covers.covers) {
      return covers;
    }
  }
  return { covers: true };
};

/**
 * Whether a runtime can bring a retained, ENDED executor back on its own disk
 * (`RuntimeAdapter.recover` restarting it). Docker can (`docker start` of the kept container).
 * MicroVM can while the VM runs on after its daemon ended (the agent starts sealantd again in
 * recovery mode on the VM's disk); a TERMINATED VM's disk is gone, which `recover` reports as
 * `missing`. Boat can the same way: a Boat VM runs on after its daemon ended, and its agent starts
 * sealantd again in recovery mode on the VM's disk. A host VM can: its data disk outlives its
 * runner container, and a fresh runner boots it in recovery mode even after the container was
 * pruned. Kubernetes cannot restart an ended Pod.
 */
export const runtimeRestartsRetainedExecutors = (adapterId: string | null | undefined): boolean =>
  adapterId === "docker" ||
  adapterId === "microvm" ||
  adapterId === "boat" ||
  adapterId === "host-vm" ||
  adapterId === "paired-node";

/**
 * Whether the runtime hands the recovery boot its capture token itself (`recover({ secretEnv })`:
 * the MicroVM and Boat agents write it on the VM, the host VM adapter stages it in the recovery
 * runner's `recovery-env.json`, and paired-node forwards it over the authenticated WSS recover
 * RPC) rather than reading a secret env file the worker stages on its host again (Docker).
 */
export const runtimeRecoveryTakesSecretEnv = (adapterId: string | null | undefined): boolean =>
  adapterId === "microvm" ||
  adapterId === "boat" ||
  adapterId === "host-vm" ||
  adapterId === "paired-node";

/**
 * Whether a runtime's "nothing to save" (exit 76) is honoured only once sealant's own records say
 * no worktree ever claimed the executor (`executorClaimEvidence`). On a host VM or paired compute
 * node the exit status comes from outside the control plane, and code that ran on the remote
 * machine could forge it to have its disk deleted; so an executor sealant knows was claimed keeps
 * its disk until a verified final capture or its owner's discard. Every other runtime reads 76
 * from a process the workspace never owned.
 */
export const runtimeChecksClaimBeforeNothingToSave = (
  adapterId: string | null | undefined,
): boolean => adapterId === "host-vm" || adapterId === "paired-node";

/**
 * Whether sealant's own records AFFIRMATIVELY show an executor was a standby that nobody ever
 * claimed (§6.2): its launch declared a standby (`standby:<id>`, sealantd's `is_standby_launch`,
 * the one identity under which the daemon writes its unclaimed marker), it named no worktree (a
 * standby is bound to one at claim), no claim of it was ever asked for through sealant
 * (`capture_claimed_at`), and no capture status sealant recorded from it names a worktree or a
 * capture head. Only such an executor's "nothing to save" is believed on a runtime whose guest
 * sends it. Anything less is claimed: a session that names no worktree takes one from the channel
 * at boot, and its harness's writes are that session's work. Unknown is claimed (fail closed).
 */
export const executorClaimEvidence = (input: {
  /** The launch declared a standby (`standby:<id>`); `undefined` when it could not be read. */
  readonly standbyLaunch: boolean | undefined;
  /** The launch named a worktree; `undefined` when its blueprint could not be read. */
  readonly launchNamedWorktree: boolean | undefined;
  /** A claim of it was asked for through sealant (`capture_claimed_at`). */
  readonly claimRecorded: boolean;
  /** A capture status sealant recorded from it names a worktree or a capture head. */
  readonly recordedStatusNamesWork: boolean;
}): { readonly claimed: false } | { readonly claimed: true; readonly why: string } => {
  if (input.standbyLaunch === undefined || input.launchNamedWorktree === undefined) {
    return { claimed: true, why: "sealant cannot read what its launch declared" };
  }
  if (!input.standbyLaunch) {
    return {
      claimed: true,
      why: "its launch was a session's, not a standby's, and a session's work is never nothing",
    };
  }
  if (input.launchNamedWorktree) {
    return { claimed: true, why: "its launch named a worktree, which its daemon claims at boot" };
  }
  if (input.claimRecorded) {
    return { claimed: true, why: "a claim of it was asked for through sealant" };
  }
  if (input.recordedStatusNamesWork) {
    return { claimed: true, why: "sealant recorded a capture status from it naming its work" };
  }
  return { claimed: false };
};

/** A standby's launch id (`standby:<id>`), as sealantd's `is_standby_launch` reads it. */
export const isStandbyLaunch = (launchId: string | null | undefined): boolean =>
  launchId !== null && launchId !== undefined && /^standby:./.test(launchId);

/** Whether a stored capture status names a worktree or a capture head (`executorClaimEvidence`). */
export const storedStatusNamesWork = (
  stored: Readonly<Record<string, unknown>> | null | undefined,
): boolean => {
  if (stored === null || stored === undefined) return false;
  const worktreeId = stored["worktreeId"];
  return (
    (typeof worktreeId === "string" && worktreeId.length > 0) || typeof stored["headN"] === "number"
  );
};
