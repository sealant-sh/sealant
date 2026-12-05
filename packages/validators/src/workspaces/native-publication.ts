import type { BoatFailureKind } from "@sealant/api-contracts";
import { Effect, Schema } from "effect";

import { IsoDateTime, TrimmedNonEmpty, Uuid } from "../schema.js";
import { workspaceImageProbeSchema } from "./workspace-image-probe.js";

/** Content hashes are lowercase SHA-256, without an OCI prefix. */
export const nativeHashSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

/** Historical facts remain readable after a trusted runtime pin changes. */
export const nativeRuntimeIdentitySchema = Schema.Struct({
  source: Schema.String.check(
    Schema.isPattern(/^ghcr\.io\/sealant-sh\/sealantd-next:[A-Za-z0-9._-]+@sha256:[a-f0-9]{64}$/),
  ),
  platform: Schema.Literal("linux/amd64"),
  manifest: nativeHashSchema,
  sealantd: nativeHashSchema,
  sealantctl: nativeHashSchema,
});

/** Scope is supplied by the authorized caller; parsing alone grants no authorization. */
export const nativeImageScopeSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("owner"),
    ownerUserId: TrimmedNonEmpty.check(
      Schema.isMaxLength(256),
      Schema.makeFilter((id) => !id.startsWith("rdm:") || "Invalid input"),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("resource-domain"),
    domainId: Schema.String.check(
      Schema.isPattern(/^rdm:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/),
    ),
  }),
]);

/** All immutable inputs participating in native publication coalescing. */
export const nativePublicationKeySchema = Schema.Struct({
  deploymentId: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(256),
    Schema.isPattern(/^[^\p{Cc}]+$/u),
    Schema.makeFilter((s) => Buffer.byteLength(s, "utf8") <= 256 || "Invalid input"),
  ),
  scope: nativeImageScopeSchema,
  recipeHash: nativeHashSchema,
  runtime: nativeRuntimeIdentitySchema,
  assetsHash: nativeHashSchema,
  platform: Schema.Literal("linux/amd64"),
});

/** Reserved before provider work, independent of a temporary worker claim. */
export const nativeBuildOwnershipSchema = Schema.Struct({
  publicationId: Uuid,
  buildId: Uuid,
  key: nativePublicationKeySchema,
});

/** Provider snapshot handle with independently checked source and creation facts. */
export const nativeSnapshotArtifactSchema = Schema.Struct({
  kind: Schema.Literal("boat-saved-snapshot"),
  owner: Uuid,
  build: Uuid,
  recipeHash: nativeHashSchema,
  receiptHash: nativeHashSchema,
  runtime: nativeRuntimeIdentitySchema,
  identity: Schema.Struct({
    name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/)).pipe(
      Schema.brand("BoatSnapshotName"),
    ),
    sourceSandboxId: Schema.String.check(
      Schema.isPattern(/^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/),
    ).pipe(Schema.brand("BoatSandboxId")),
    createdAt: IsoDateTime,
    snapshotId: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,256}$/))),
  }),
});

/** Factual daemon support does not establish executor recovery integration. */
export const nativePublicationEvidenceSchema = Schema.Struct({
  imageProbe: workspaceImageProbeSchema,
  receiptHash: nativeHashSchema,
  receipt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(262144)),
  runtime: nativeRuntimeIdentitySchema,
  assetsHash: nativeHashSchema,
  recipeHash: nativeHashSchema,
  daemonRecovery: Schema.Literals(["supported", "unsupported", "unknown"]),
  executorRecovery: Schema.Literal("unverified"),
});

/** Exact owned publication; this is never an OCI image. */
export const nativePublicationSchema = Schema.Struct({
  kind: Schema.Literal("boat-native"),
  publicationId: Uuid,
  snapshot: nativeSnapshotArtifactSchema,
  evidence: nativePublicationEvidenceSchema,
});

/** Immutable build reservation handed to the native mechanism. */
export type NativeBuildOwnership = typeof nativeBuildOwnershipSchema.Type;
/** Complete internal publication key, with explicit caller-authorized scope. */
export type NativePublicationKey = typeof nativePublicationKeySchema.Type;
/** Parsed native publication and its original installation evidence. */
export type NativePublication = typeof nativePublicationSchema.Type;
/** Probe, receipt and measured runtime provenance preserved through reuse. */
export type NativePublicationEvidence = typeof nativePublicationEvidenceSchema.Type;

/**
 * runId is the workspace_attempts UUID, not a runs-table conversation key.
 * The initial runtime-instance row uses that same attempt UUID; keep the equality fence.
 */
export const nativeArtifactConsumerSchema = Schema.Struct({
  runId: Uuid.pipe(Schema.brand("NativeConsumerAttemptId")),
  runtimeInstanceId: Uuid.pipe(Schema.brand("NativeConsumerRuntimeInstanceId")),
}).check(
  Schema.makeFilter(
    (consumer) => String(consumer.runId) === String(consumer.runtimeInstanceId) || "Invalid input",
  ),
);

/** A consumer remains pinned in every state except canonical explicit release. */
export const nativeConsumerStateSchema = Schema.Literals([
  "pending",
  "live",
  "retained",
  "unknown",
  "released",
]);

/** A generation and token fence each external operation's completion. */
export const nativeCatalogClaimSchema = Schema.Struct({
  publicationId: Uuid,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  token: Uuid,
  purpose: Schema.Literals(["build", "reconcile", "remove"]),
  expiresAt: Schema.Date,
});
/**
 * The Boat failure kinds after which a build may pass on a later try with the same key and
 * account, so the next launch spends the one fresh reservation on it: Boat did not answer, a rate
 * limit, no machine, the plan's running limit (it frees when a session stops), and a refusal
 * sealant does not classify. Every other kind (the key, its permissions, the account, billing, a
 * trial, the snapshot allowance) needs a person; the build stays quarantined with that kind as its
 * reason.
 */
export const NATIVE_REBUILD_BOAT_FAILURES = [
  "native-boat-no-answer",
  "native-boat-rate-limited",
  "native-boat-no-machine",
  "native-boat-running-limit",
  "native-boat-refused",
] as const satisfies readonly `native-boat-${BoatFailureKind}`[];

/**
 * The Boat failure kinds a person fixes in Boat (a new key, a permission, paying, a plan, a freed
 * snapshot slot). A build quarantined for one stays so, reading its kind back to every launch,
 * until the cause may have cleared: the account's key is rotated, or a check of it (on demand or
 * the daily refresh) reports the wallet can start. Then it is reopened, and the next launch tries
 * it once more; a fresh refusal quarantines the new build with the fresh reason, until the next
 * such event.
 */
export const NATIVE_REOPEN_BOAT_FAILURES = [
  "native-boat-key-refused",
  "native-boat-key-expired",
  "native-boat-permission-missing",
  "native-boat-sandbox-outside-key",
  "native-boat-organization-mismatch",
  "native-boat-account-suspended",
  "native-boat-billing-required",
  "native-boat-member-cap",
  "native-boat-trial-restricted",
  "native-boat-snapshot-allowance-full",
] as const satisfies readonly `native-boat-${BoatFailureKind}`[];
export const nativeReopenReasonSchema = Schema.Literals(NATIVE_REOPEN_BOAT_FAILURES);
export type NativeReopenReason = (typeof NATIVE_REOPEN_BOAT_FAILURES)[number];

/** Only completed construction failures may spend one fresh reservation. Integrity and cleanup stay closed. */
export const nativeBuildRetryReasonSchema = Schema.Literals([
  "native-provider-transport_error",
  "native-provider-provider_error",
  "native-guest-command-failed",
  "native-sandbox-failed",
  "native-save-failed",
  "native-interrupted",
  ...NATIVE_REBUILD_BOAT_FAILURES,
]);
const reservation = Schema.Struct({
  buildAttempt: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(2),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(1))),
  replacesPublicationId: Schema.NullOr(Uuid).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  ownership: nativeBuildOwnershipSchema,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  claim: Schema.NullOr(nativeCatalogClaimSchema),
  createdAt: Schema.Date,
  readyAt: Schema.NullOr(Schema.Date),
  reason: Schema.NullOr(Schema.String),
  /** When a quarantine a person may have fixed was reopened (`NATIVE_REOPEN_BOAT_FAILURES`). */
  reopenedAt: Schema.NullOr(Schema.Date).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
/** Parsed lifecycle states keep incomplete publications out of ready/removal paths. */
export const nativeCatalogRecordSchema = Schema.Union([
  Schema.Struct({
    ...reservation.fields,
    state: Schema.Literal("reserved"),
    publication: Schema.Null,
  }),
  Schema.Struct({
    ...reservation.fields,
    state: Schema.Literal("building"),
    publication: Schema.Null,
  }),
  // Replaced by the next launch's build: a first build that failed for a retryable reason, or a
  // quarantine a person may have fixed, reopened (either attempt).
  Schema.Struct({
    ...reservation.fields,
    state: Schema.Literal("superseded"),
    publication: Schema.Null,
    claim: Schema.Null,
    reason: Schema.Union([nativeBuildRetryReasonSchema, nativeReopenReasonSchema]),
  }),
  Schema.Struct({
    ...reservation.fields,
    state: Schema.Literal("ready"),
    publication: nativePublicationSchema,
  }),
  Schema.Struct({
    ...reservation.fields,
    state: Schema.Literal("retiring"),
    publication: nativePublicationSchema,
  }),
  Schema.Struct({
    ...reservation.fields,
    state: Schema.Literal("removed"),
    publication: nativePublicationSchema,
  }),
  Schema.Struct({
    ...reservation.fields,
    state: Schema.Literal("quarantined"),
    publication: Schema.NullOr(nativePublicationSchema),
  }),
]).check(
  Schema.makeFilter(
    (record) =>
      (record.buildAttempt === 1) === (record.replacesPublicationId === null) ||
      "Replacement builds require their exact predecessor",
  ),
  Schema.makeFilter(
    (record) =>
      record.state !== "superseded" ||
      (Schema.is(nativeReopenReasonSchema)(record.reason)
        ? record.reopenedAt !== null
        : record.buildAttempt === 1) ||
      "Only a first build, or a reopened quarantine, is superseded",
  ),
);
/** Exact durable consumer binding, unchanged by retries. */
export type NativeArtifactConsumer = typeof nativeArtifactConsumerSchema.Type;
/** Parsed reservation; editable ORM rows never leave the repository. */
export type NativeCatalogRecord = typeof nativeCatalogRecordSchema.Type;
/** Claim ownership is temporary; expiration never releases a consumer. */
export type NativeCatalogClaim = typeof nativeCatalogClaimSchema.Type;
/** A released consumer is a permanent tombstone for that binding. */
export type NativeConsumerState = typeof nativeConsumerStateSchema.Type;
