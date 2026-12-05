/**
 * What the native publication repositories share: the publication record, its error, and the
 * row lock and pins more than one of them takes.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  nativeCatalogRecordSchema,
  nativePublicationSchema,
  type NativeArtifactConsumer,
  type NativeBuildOwnership,
  type NativeCatalogClaim,
  type NativeCatalogRecord,
  type NativePublication,
  type NativePublicationKey,
} from "@sealant/validators";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { SealantDB } from "../../client/service.js";
import {
  nativePublicationConsumers as consumers,
  nativePublications as publications,
} from "../../schema/native-publications.js";

/** Persistence failures never imply a publication was absent or a consumer was released. */
export class NativeCatalogStoreError extends Schema.TaggedError<NativeCatalogStoreError>()(
  "NativeCatalogStoreError",
  {
    operation: Schema.String,
    /**
     * `publication-removing` on reserve: this key's image is being removed (retiring, or its
     * removal pending). Not a conflict of the caller's: a launch waits for the removal, then
     * builds the image again.
     */
    code: Schema.Literals([
      "store-unavailable",
      "malformed-state",
      "consumer-conflict",
      "consumer-released",
      "stale-claim",
      "invalid-input",
      "account-unavailable",
      "publication-removing",
    ]),
  },
) {
  override get message(): string {
    return `Native catalog store failed during ${this.operation}: ${this.code}`;
  }
}

/**
 * What a retention pass of one Boat account keeps. An image is retired only when no run holds it,
 * its key is not one a workspace that can still start would look up (`wanted`), no build for its
 * image scope is queued or running, and nothing has used it since `unusedSince`: it became ready
 * before then, and no run was pinned to it or released it after.
 */
export interface NativeRetentionPolicy {
  readonly wanted: ReadonlyArray<NativePublicationKey>;
  readonly unusedSince: Date;
}

/** A workspace that can still start, as retention reads it: its latest launch's spec and scope. */
export interface NativeStartableWorkspace {
  readonly workspaceId: string;
  /** The latest build job's request, unparsed: the spec that job's acquire planned from. */
  readonly spec: unknown;
  readonly scope: unknown;
  /**
   * The runtime the latest launch resolved to (`workspace_runtime_instances.adapter`), or null
   * when none is recorded yet (queued, or failed before a runtime was chosen). Every create has an
   * image scope whatever its runtime, so this is what tells a Docker workspace from a Boat one.
   */
  readonly adapter: string | null;
}

export const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const scopeId = (scope: NativePublicationKey["scope"]) =>
  scope.kind === "owner" ? scope.ownerUserId : scope.domainId;

export const clearClaim = { claimToken: null, claimUntil: null, claimPurpose: null };

/** A caller's instant as SQL takes it; an invalid date is refused. */
export const instant = (value: Date): string => {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new Error("instant");
  return value.toISOString();
};

export const parseRow = (
  row: typeof publications.$inferSelect,
): Effect.Effect<NativeCatalogRecord, NativeCatalogStoreError> =>
  Effect.try({
    try: () => {
      const record = Schema.decodeUnknownSync(nativeCatalogRecordSchema)({
        ownership: { publicationId: row.id, buildId: row.buildId, key: row.keyPayload },
        state: row.state,
        generation: row.generation,
        claim:
          row.claimToken === null
            ? null
            : {
                publicationId: row.id,
                token: row.claimToken,
                generation: row.generation,
                purpose: row.claimPurpose,
                expiresAt: row.claimUntil,
              },
        publication: row.publication,
        createdAt: row.createdAt,
        readyAt: row.readyAt,
        reason: row.reason,
        reopenedAt: row.reopenedAt,
        buildAttempt: row.buildAttempt,
        replacesPublicationId: row.replacesPublicationId,
      });
      const key = record.ownership.key;
      if (
        row.keyHash !== digest(key) ||
        row.deploymentId !== key.deploymentId ||
        row.scopeKind !== key.scope.kind ||
        row.scopeId !== scopeId(key.scope) ||
        row.recipeHash !== key.recipeHash ||
        (row.claimToken === null && (row.claimUntil !== null || row.claimPurpose !== null))
      )
        throw new Error("binding");
      if (record.publication !== null) checkPublication(record.ownership, record.publication);
      return record;
    },
    catch: () => new NativeCatalogStoreError({ operation: "read", code: "malformed-state" }),
  });

export const checkPublication = (
  ownership: NativeBuildOwnership,
  input: NativePublication,
): void => {
  const publication = Schema.decodeUnknownSync(nativePublicationSchema)(input);
  const { snapshot, evidence } = publication;
  const receipt: unknown = JSON.parse(evidence.receipt);
  if (
    publication.publicationId !== ownership.publicationId ||
    snapshot.build !== ownership.buildId ||
    snapshot.recipeHash !== ownership.key.recipeHash ||
    evidence.recipeHash !== ownership.key.recipeHash ||
    snapshot.receiptHash !== evidence.receiptHash ||
    createHash("sha256").update(evidence.receipt).digest("hex") !== evidence.receiptHash ||
    evidence.assetsHash !== ownership.key.assetsHash ||
    !isDeepStrictEqual(snapshot.runtime, ownership.key.runtime) ||
    !isDeepStrictEqual(evidence.runtime, ownership.key.runtime) ||
    typeof receipt !== "object" ||
    receipt === null ||
    !("ownership" in receipt) ||
    !isDeepStrictEqual(receipt.ownership, ownership) ||
    !("owner" in receipt) ||
    receipt.owner !== snapshot.owner ||
    !("build" in receipt) ||
    receipt.build !== snapshot.build ||
    !("recipeHash" in receipt) ||
    receipt.recipeHash !== evidence.recipeHash ||
    !("assetsHash" in receipt) ||
    receipt.assetsHash !== evidence.assetsHash ||
    !("runtime" in receipt) ||
    !isDeepStrictEqual(receipt.runtime, evidence.runtime) ||
    !("probe" in receipt) ||
    !isDeepStrictEqual(receipt.probe, evidence.imageProbe)
  )
    throw new Error("publication binding");
};

export const consumerWhere = (consumer: NativeArtifactConsumer) =>
  and(
    eq(consumers.runId, consumer.runId),
    eq(consumers.runtimeInstanceId, consumer.runtimeInstanceId),
  );

export const fence = (claim: NativeCatalogClaim) =>
  and(
    eq(publications.id, claim.publicationId),
    eq(publications.generation, claim.generation),
    eq(publications.claimToken, claim.token),
    eq(publications.claimPurpose, claim.purpose),
    sql`${publications.claimUntil} > clock_timestamp()`,
  );

export const boundary = <A, E>(
  operation: string,
  action: Effect.Effect<A, E>,
): Effect.Effect<A, NativeCatalogStoreError> =>
  action.pipe(
    Effect.mapError((error) =>
      error instanceof NativeCatalogStoreError
        ? error
        : new NativeCatalogStoreError({ operation, code: "store-unavailable" }),
    ),
  );

/** Database helpers the pieces of this repository share. */
export const makeQueries = (db: SealantDB["Service"]) => {
  const lock = (id: string) =>
    db.select().from(publications).where(eq(publications.id, id)).for("update");
  return { lock };
};
