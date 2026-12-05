import { Schema } from "effect";

import { NonEmpty, StrictStruct, Uuid } from "../schema.js";
import {
  nativeArtifactConsumerSchema,
  nativeImageScopeSchema,
  nativePublicationSchema,
} from "./native-publication.js";

const name = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/));
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const sandbox = Schema.String.check(Schema.isPattern(/^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/));
const instant = Schema.NullOr(Schema.Date);

/** Immutable provider target, publication and run identity, reserved before bootstrap delivery. */
export const boatExecutionTargetSchema = StrictStruct({
  deploymentId: name,
  workspaceId: name,
  runId: name,
  runtimeInstanceId: name,
  launchAttemptId: name,
  sourceId: name,
  sandboxId: sandbox,
  diskLineage: name,
  bootId: Uuid,
  manifestDigest: hash,
});
/** Parsed execution identity. Parsing does not authorize allocation or resource access. */
export type BoatExecutionTarget = typeof boatExecutionTargetSchema.Type;

/** Pins are resolved once; retries deliver the original sealed bytes. */
export const boatAdmissionPinsSchema = StrictStruct({
  credentialVersions: Schema.Array(StrictStruct({ id: name, version: name })),
  dotfiles: Schema.Array(StrictStruct({ name, sha256: hash })),
});
/** Exact launch-time resolutions, kept inside the sealed launch material. */
export type BoatAdmissionPins = typeof boatAdmissionPinsSchema.Type;

/** The worker must authorize scope before reservation. A consumer already pins this exact publication. */
export const boatRunInputSchema = StrictStruct({
  deploymentId: name,
  /**
   * The stored Boat account the run is created under (its key, its deployment). Absent: the
   * install's default account, the env key.
   */
  accountId: Schema.optional(Uuid),
  workspaceId: name,
  consumer: nativeArtifactConsumerSchema,
  launchAttemptId: name,
  publication: nativePublicationSchema,
  scope: nativeImageScopeSchema,
  sourceKind: Schema.Literals(["git", "capture", "empty"]),
  /**
   * `"none"`: the workspace was created never to be linked to project resources
   * (`runtime.resources` of its stored spec), read once at launch and frozen on the run's row. Such
   * a run has no resource gateway, tunnel or in-VM resolver; readiness, the removal and every sweep
   * read this, and nothing derives it again. Absent: the run has a gateway and a tunnel.
   */
  resources: Schema.optional(Schema.Literal("none")),
});
/** What a launch asks Boat for; retries may not substitute another source or run. */
export type BoatRunInput = typeof boatRunInputSchema.Type;

/**
 * What a launch was isolated under, frozen before it is pushed: the gateway's and the guest's
 * network receipts, or the fact that the run has no resource network at all (a workspace created
 * with `runtime.resources: "none"`), after which the guest is never given one.
 */
export const boatRunIsolationSchema = Schema.Union([
  StrictStruct({ resourceReceipt: hash, tunnelReceipt: hash }),
  StrictStruct({ resources: Schema.Literal("none") }),
]);
export type BoatRunIsolation = typeof boatRunIsolationSchema.Type;

/**
 * Why a run's VM is held for an operator. `create-unresolved`: create was issued, no VM carries
 * its labels, and its key may have expired at Boat, so neither a replay nor a refusal can say
 * whether a VM exists. Discovery keeps looking.
 */
export const boatRunHeldReasonSchema = Schema.Literals([
  "allocation-conflict",
  "lifetime-unverified",
  "run-stopped",
  "create-unresolved",
]);

/**
 * How sealant knows Boat holds no VM for a run. `not-found`: Boat's typed 404 for a VM it had
 * reported past creation. `deletion-completed`: Boat's own deletion operation for it completed.
 * `never-created`: create was never issued, or Boat definitively refused it under the run's key.
 * `unreachable`: the run was made before sealant recorded wallets, and Boat has its VM in none of the
 * wallets the key can bill (or the key cannot list them): sealant stops tracking it and says so,
 * never that Boat deleted it.
 */
export const boatRunAbsentBasisSchema = Schema.Literals([
  "not-found",
  "deletion-completed",
  "never-created",
  "unreachable",
]);
export type BoatRunAbsentBasis = typeof boatRunAbsentBasisSchema.Type;

/**
 * One Boat run, as its one row holds it. Every fact is a column, written by one guarded statement
 * and never rewritten: what was asked of Boat (the create and its key), what Boat answered (the
 * VM, its creation seen, its deletion, its absence), and what was handed to the VM's agent (the
 * bound target, the sealed bearer, the launch). Secret-bearing values are ciphertext only.
 */
export const boatRunSchema = StrictStruct({
  runId: name,
  deploymentId: name,
  /** The stored Boat account the run was created under; null for the install's default one. */
  accountId: Schema.NullOr(Uuid),
  publicationId: Uuid,
  workspaceId: name,
  launchAttemptId: name,
  manifestDigest: hash,
  /** The saved snapshot create names, frozen so a replay under the key asks for the same VM. */
  snapshotName: NonEmpty,
  resources: Schema.NullOr(Schema.Literal("none")),
  idempotencyKey: Uuid,
  diskLineage: Uuid,
  /**
   * When create was durably issued, by the database's clock. It bounds only when a replay under
   * the same idempotency key is safe (Boat keeps a key for 24 hours); it never stands for an
   * observation.
   */
  createIssuedAt: instant,
  /**
   * When the first replay of create under the run's key was marked, by the database's clock,
   * before it was sent. A refusal of the first create proves Boat holds no VM only while this is
   * null.
   */
  replayIssuedAt: instant,
  sandboxId: Schema.NullOr(sandbox),
  /**
   * When Boat first reported the VM past creation (a state after `cloning`). Until then a 404 may
   * be Boat not yet able to read a VM it accepted, so it is never absence.
   */
  createdSeenAt: instant,
  target: Schema.NullOr(boatExecutionTargetSchema),
  exchangeId: Schema.NullOr(Uuid),
  /** The bind exchange in flight: its public key and its sealed private key, until the bearer is sealed. */
  exchangePublicKey: Schema.NullOr(
    Schema.String.check(Schema.isMinLength(100), Schema.isMaxLength(4096)),
  ),
  sealedExchange: Schema.NullOr(NonEmpty),
  sealedControl: Schema.NullOr(NonEmpty),
  admissionOperationId: Schema.NullOr(Uuid),
  admissionEpoch: Schema.NullOr(
    Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  ),
  admissionDigest: Schema.NullOr(hash),
  /** Whether the launch asks the agent for the workspace's own Docker (launch contract v2). */
  docker: Schema.NullOr(Schema.Boolean),
  /** The sealed launch material: pushed once, then kept for redaction until Boat has no VM. */
  sealedLaunch: Schema.NullOr(NonEmpty),
  isolation: Schema.NullOr(boatRunIsolationSchema),
  /** The launch push was issued: from here on a daemon may have run on the VM. */
  launchIssuedAt: instant,
  /** The agent acknowledged the launch. */
  launchAcceptedAt: instant,
  /** Nothing can start on the VM again. With no launch issued, nothing ever ran on it. */
  fencedAt: instant,
  /** The claim on the first DELETE: one call sends it, and no other does while the claim is live. */
  deletionClaimedAt: instant,
  deletionOperationId: Schema.NullOr(Schema.String.check(Schema.isPattern(/^bdop_[a-f0-9]{32}$/))),
  deletionCompletedAt: instant,
  absentAt: instant,
  absentBasis: Schema.NullOr(boatRunAbsentBasisSchema),
  heldReason: Schema.NullOr(boatRunHeldReasonSchema),
  conflictingSandboxes: Schema.Array(sandbox).check(Schema.isMaxLength(200)),
}).check(
  Schema.makeFilter((run) => {
    const issues: Array<Schema.FilterIssue> = [];

    const { target } = run;
    const admitted = [
      run.admissionOperationId,
      run.admissionEpoch,
      run.admissionDigest,
      run.docker,
    ];
    const valid =
      (run.sandboxId !== null ||
        (target === null &&
          run.createdSeenAt === null &&
          run.deletionClaimedAt === null &&
          run.deletionOperationId === null)) &&
      (run.createIssuedAt !== null || run.sandboxId === null) &&
      (run.replayIssuedAt === null || run.createIssuedAt !== null) &&
      (target === null ||
        (target.deploymentId === run.deploymentId &&
          target.workspaceId === run.workspaceId &&
          target.runId === run.runId &&
          target.runtimeInstanceId === run.runId &&
          target.launchAttemptId === run.launchAttemptId &&
          target.sourceId === run.publicationId &&
          target.sandboxId === run.sandboxId &&
          target.diskLineage === run.diskLineage &&
          target.manifestDigest === run.manifestDigest)) &&
      (run.exchangeId === null || target !== null) &&
      (run.sealedExchange === null ||
        (run.exchangeId !== null && run.exchangePublicKey !== null)) &&
      (run.sealedControl === null || (run.exchangeId !== null && run.sealedExchange === null)) &&
      (admitted.every((value) => value === null) || admitted.every((value) => value !== null)) &&
      (run.admissionOperationId === null || run.exchangeId !== null) &&
      (run.sealedLaunch === null || run.admissionOperationId !== null) &&
      (run.isolation === null || run.admissionOperationId !== null) &&
      (run.launchIssuedAt === null || run.admissionOperationId !== null) &&
      (run.launchAcceptedAt === null || run.launchIssuedAt !== null) &&
      (run.deletionCompletedAt === null ||
        (run.deletionOperationId !== null && run.absentAt !== null)) &&
      (run.absentAt === null
        ? run.absentBasis === null
        : run.absentBasis === "never-created"
          ? run.sandboxId === null
          : // Unreachable: its VM, or its create's, is in no wallet the key can bill.
            run.absentBasis === "unreachable" ||
            (run.sandboxId !== null &&
              (run.absentBasis === "deletion-completed" ||
                (run.absentBasis === "not-found" && run.createdSeenAt !== null)))) &&
      (run.heldReason === null ||
        (run.absentAt === null &&
          target === null &&
          (run.heldReason === "lifetime-unverified"
            ? run.sandboxId !== null
            : run.sandboxId === null) &&
          (run.heldReason === "run-stopped"
            ? run.createIssuedAt === null
            : run.createIssuedAt !== null))) &&
      (run.heldReason === "allocation-conflict"
        ? run.conflictingSandboxes.length >= 2
        : run.conflictingSandboxes.length === 0) &&
      new Set(run.conflictingSandboxes).size === run.conflictingSandboxes.length;
    if (!valid) issues.push("Invalid Boat run");

    return issues;
  }),
);
/** Parsed durable ownership of one run's VM; a stored row is parsed before any external effect. */
export type BoatRun = typeof boatRunSchema.Type;

/**
 * How far the run's VM is, read from the row: `reserved` (create not issued), `issued` (create
 * issued, no VM known yet), `allocated` (a VM, not bound), `bound` (its boot is the run's target),
 * `held` (for an operator), `deleting` (the first DELETE is claimed, or Boat's deletion operation
 * is on record) and `deleted` (Boat holds no VM for the run, by a committed absence).
 */
export type BoatRunVmPhase =
  | "reserved"
  | "issued"
  | "allocated"
  | "bound"
  | "held"
  | "deleting"
  | "deleted";
export const boatRunVmPhase = (run: BoatRun): BoatRunVmPhase =>
  run.absentAt !== null
    ? "deleted"
    : run.deletionClaimedAt !== null || run.deletionOperationId !== null
      ? "deleting"
      : run.heldReason !== null
        ? "held"
        : run.sandboxId === null
          ? run.createIssuedAt === null
            ? "reserved"
            : "issued"
          : run.target === null
            ? "allocated"
            : "bound";

/**
 * How far the run's launch is, read from the row: `none` (no bind exchange yet), `exchange` (the
 * bind is in flight), `control` (the bearer is sealed), `installed` (the launch is sealed),
 * `issued` (its push was issued), `running` (the agent acknowledged it), `held` (fenced after its
 * push was issued: a daemon may have run) and `aborted` (fenced before any push: nothing ran).
 */
export type BoatRunLaunchPhase =
  | "none"
  | "exchange"
  | "control"
  | "installed"
  | "issued"
  | "running"
  | "held"
  | "aborted";
export const boatRunLaunchPhase = (run: BoatRun): BoatRunLaunchPhase =>
  run.fencedAt !== null
    ? run.launchIssuedAt !== null
      ? "held"
      : "aborted"
    : run.launchAcceptedAt !== null
      ? "running"
      : run.launchIssuedAt !== null
        ? "issued"
        : run.admissionOperationId !== null
          ? "installed"
          : run.sealedControl !== null
            ? "control"
            : run.exchangeId !== null
              ? "exchange"
              : "none";

/** Whether a launch push was issued to the VM's agent: a daemon may have run on it. */
export const boatRunLaunched = (run: BoatRun): boolean => run.launchIssuedAt !== null;
