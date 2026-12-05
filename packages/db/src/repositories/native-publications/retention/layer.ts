import { isDeepStrictEqual } from "node:util";

import {
  nativePublicationKeySchema,
  nativePublicationSchema,
  type NativeBuildOwnership,
  type NativeCatalogClaim,
  type NativePublicationKey,
} from "@sealant/validators";
import { and, asc, desc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { Effect, Layer, Result, Schema } from "effect";

import { SealantDB } from "../../../client/service.js";
import { boatAccounts } from "../../../schema/boat-accounts.js";
import { workspaces } from "../../../schema/control-plane.js";
import {
  nativePublicationConsumers as consumers,
  nativePublications as publications,
} from "../../../schema/native-publications.js";
import {
  ociImageBuildJobs,
  workspaceRuntimeInstances,
} from "../../../schema/workspace-build-jobs.js";
import { deploymentCreateWallet, inWallet } from "../../boat-wallets.js";
import {
  NativeCatalogStoreError,
  type NativeRetentionPolicy,
  digest,
  scopeId,
  clearClaim,
  instant,
  parseRow,
  fence,
  boundary,
  makeQueries,
} from "../shared.js";
import { NativePublicationRetentionRepo } from "./service.js";

/** A retirement asked with a policy this store cannot read. */
const invalidRetirement = () =>
  new NativeCatalogStoreError({ operation: "retire", code: "invalid-input" });

export const make: Effect.Effect<NativePublicationRetentionRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const { lock } = makeQueries(db);

    const pins = (id: string) =>
      db
        .select({ runId: consumers.runId })
        .from(consumers)
        .where(and(eq(consumers.publicationId, id), ne(consumers.state, "released")))
        .limit(1);

    const candidates = Effect.fnUntraced(function* (
      scope: Pick<NativePublicationKey, "deploymentId" | "scope">,
      limit: number,
      after?: string,
    ) {
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 200 ||
        (after !== undefined &&
          !Result.isSuccess(
            Schema.decodeUnknownResult(nativePublicationSchema.fields.publicationId)(after),
          ))
      )
        return yield* Effect.fail(
          new NativeCatalogStoreError({ operation: "candidates", code: "invalid-input" }),
        );
      const rows = yield* db
        .select()
        .from(publications)
        .where(
          and(
            eq(publications.deploymentId, scope.deploymentId),
            eq(publications.scopeKind, scope.scope.kind),
            eq(publications.scopeId, scopeId(scope.scope)),
            after === undefined ? undefined : gt(publications.id, after),
            sql`(${publications.state} in ('ready','retiring') or (${publications.state} = 'quarantined' and ${publications.reason} = 'native-removal-pending'))`,
          ),
        )
        .orderBy(asc(publications.id))
        .limit(limit);
      return yield* Effect.forEach(rows, parseRow);
    });

    const retire = Effect.fnUntraced(function* (id: string, policy?: NativeRetentionPolicy) {
      const parsed =
        policy === undefined
          ? undefined
          : {
              wanted: new Set(
                (yield* Effect.forEach(policy.wanted, (key) =>
                  Schema.decodeUnknownEffect(nativePublicationKeySchema)(key),
                ).pipe(Effect.mapError(invalidRetirement))).map(digest),
              ),
              unusedSince: yield* Effect.try({
                try: () => instant(policy.unusedSince),
                catch: invalidRetirement,
              }),
            };
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          if (parsed !== undefined) {
            // The account first, as reserve and removal take it: an account whose removal was
            // asked is left to that removal, which deletes every image it holds.
            const [owner] = yield* db
              .select({ deploymentId: publications.deploymentId })
              .from(publications)
              .where(eq(publications.id, id));
            if (owner === undefined) return undefined;
            const [account] = yield* db
              .select({ removalRequestedAt: boatAccounts.removalRequestedAt })
              .from(boatAccounts)
              .where(eq(boatAccounts.deploymentId, owner.deploymentId))
              .for("share");
            if (account !== undefined && account.removalRequestedAt !== null) return undefined;
          }
          const [row] = yield* lock(id);
          if (row === undefined) return undefined;
          const record = yield* parseRow(row);
          if (record.state === "retiring") return record;
          const retryRemoval =
            record.state === "quarantined" &&
            record.reason === "native-removal-pending" &&
            record.publication !== null;
          if ((record.state !== "ready" && !retryRemoval) || (yield* pins(id)).length !== 0)
            return undefined;
          if (retryRemoval) {
            const [updated] = yield* db
              .update(publications)
              .set({
                state: "retiring",
                generation: sql`${publications.generation} + 1`,
                ...clearClaim,
              })
              .where(eq(publications.id, id))
              .returning();
            return updated === undefined ? undefined : yield* parseRow(updated);
          }
          if (parsed === undefined || parsed.wanted.has(row.keyHash)) return undefined;
          // A build of this image scope queued or running may be about to look this image up: its
          // spec was not read when the wanted keys were.
          const [inFlight] = yield* db
            .select({ id: ociImageBuildJobs.id })
            .from(ociImageBuildJobs)
            .where(
              and(
                sql`${ociImageBuildJobs.imageScope} = ${JSON.stringify(record.ownership.key.scope)}::jsonb`,
                inArray(ociImageBuildJobs.status, ["queued", "running"]),
              ),
            )
            .limit(1);
          if (inFlight !== undefined) return undefined;
          const [updated] = yield* db
            .update(publications)
            .set({
              state: "retiring",
              generation: sql`${publications.generation} + 1`,
              ...clearClaim,
            })
            .where(
              and(
                eq(publications.id, id),
                sql`${publications.readyAt} <= ${parsed.unusedSince}::timestamptz`,
                sql`not exists (select 1 from ${consumers} where ${consumers.publicationId} = ${publications.id} and (${consumers.createdAt} > ${parsed.unusedSince}::timestamptz or ${consumers.releasedAt} > ${parsed.unusedSince}::timestamptz))`,
              ),
            )
            .returning();
          return updated === undefined ? undefined : yield* parseRow(updated);
        }),
      );
    });

    const images = Effect.fnUntraced(function* (input: {
      readonly deploymentId: string;
      readonly limit: number;
      readonly after?: string;
    }) {
      if (
        !Number.isInteger(input.limit) ||
        input.limit < 1 ||
        input.limit > 200 ||
        (input.after !== undefined &&
          !Result.isSuccess(
            Schema.decodeUnknownResult(nativePublicationSchema.fields.publicationId)(input.after),
          ))
      )
        return yield* Effect.fail(
          new NativeCatalogStoreError({ operation: "images", code: "invalid-input" }),
        );
      // Retention removes an image with requests that name the wallet the account creates in now,
      // so it reads only the images recorded there. One recorded in another wallet is removed by a
      // client that names its own; one whose wallet is unknown or unreachable is never removed.
      const current = (yield* deploymentCreateWallet(db, input.deploymentId)).wallet;
      if (current.kind === "unresolved") return [];
      const rows = yield* db
        .select()
        .from(publications)
        .where(
          and(
            eq(publications.deploymentId, input.deploymentId),
            input.after === undefined ? undefined : gt(publications.id, input.after),
            sql`(${publications.state} in ('ready','retiring') or (${publications.state} = 'quarantined' and ${publications.reason} = 'native-removal-pending'))`,
            inWallet(publications, current.wallet),
          ),
        )
        .orderBy(asc(publications.id))
        .limit(input.limit);
      return yield* Effect.forEach(rows, parseRow);
    });

    const startable = Effect.fnUntraced(function* (input: {
      readonly deploymentId: string;
      readonly stoppedSince: Date;
      readonly limit: number;
      readonly after?: string;
    }) {
      if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 500)
        return yield* Effect.fail(
          new NativeCatalogStoreError({ operation: "startable", code: "invalid-input" }),
        );
      const stoppedSince = yield* Effect.try({
        try: () => instant(input.stoppedSince),
        catch: () => new NativeCatalogStoreError({ operation: "startable", code: "invalid-input" }),
      });
      // A stored account's deployment has its row; the install's own account has none, and its
      // workspaces name no account.
      const [account] = yield* db
        .select({ id: boatAccounts.id })
        .from(boatAccounts)
        .where(eq(boatAccounts.deploymentId, input.deploymentId));
      const accountOfSpec = sql`(${ociImageBuildJobs.requestPayload} -> 'runtime' ->> 'boatAccountId')`;
      const rows = yield* db
        .selectDistinctOn([workspaces.id], {
          workspaceId: workspaces.id,
          spec: ociImageBuildJobs.requestPayload,
          scope: ociImageBuildJobs.imageScope,
          adapter: workspaceRuntimeInstances.adapter,
        })
        .from(workspaces)
        .innerJoin(ociImageBuildJobs, eq(ociImageBuildJobs.runId, workspaces.latestRunId))
        .leftJoin(
          workspaceRuntimeInstances,
          eq(workspaceRuntimeInstances.runId, workspaces.latestRunId),
        )
        .where(
          and(
            isNull(workspaces.archivedAt),
            sql`${ociImageBuildJobs.imageScope} is not null`,
            account === undefined
              ? sql`${accountOfSpec} is null`
              : sql`${accountOfSpec} = ${account.id}`,
            sql`(${workspaces.status} not in ('stopped','failed') or ${workspaces.updatedAt} >= ${stoppedSince}::timestamptz)`,
            input.after === undefined ? undefined : gt(workspaces.id, input.after),
          ),
        )
        .orderBy(asc(workspaces.id), desc(ociImageBuildJobs.createdAt))
        .limit(input.limit);
      return rows;
    });

    const withdraw = Effect.fnUntraced(function* (ownership: NativeBuildOwnership) {
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          const [row] = yield* lock(ownership.publicationId);
          if (row === undefined) return undefined;
          const record = yield* parseRow(row);
          if (
            !isDeepStrictEqual(record.ownership, ownership) ||
            (!["ready", "retiring", "removed"].includes(record.state) &&
              !(record.state === "quarantined" && record.reason === "native-removal-pending")) ||
            (yield* pins(ownership.publicationId)).length !== 0
          )
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "withdraw", code: "consumer-conflict" }),
            );
          if (record.state === "removed" || record.state === "retiring") return record;
          const [updated] = yield* db
            .update(publications)
            .set({
              state: "retiring",
              generation: sql`${publications.generation} + 1`,
              ...clearClaim,
            })
            .where(
              and(
                eq(publications.id, row.id),
                sql`(${publications.claimUntil} is null or ${publications.claimUntil} <= now())`,
              ),
            )
            .returning();
          return updated === undefined ? undefined : yield* parseRow(updated);
        }),
      );
    });

    const removed = Effect.fnUntraced(function* (claim: NativeCatalogClaim) {
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          yield* lock(claim.publicationId);
          if (claim.purpose !== "remove" || (yield* pins(claim.publicationId)).length !== 0)
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "removed", code: "stale-claim" }),
            );
          const [updated] = yield* db
            .update(publications)
            .set({ state: "removed", ...clearClaim })
            .where(and(fence(claim), eq(publications.state, "retiring")))
            .returning({ id: publications.id });
          if (updated === undefined)
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "removed", code: "stale-claim" }),
            );
        }),
      );
    });
    return NativePublicationRetentionRepo.of({
      candidates: (scope, limit, after) => boundary("candidates", candidates(scope, limit, after)),
      retire: (id, policy) => boundary("retire", retire(id, policy)),
      images: (input) => boundary("images", images(input)),
      startable: (input) => boundary("startable", startable(input)),
      withdraw: (ownership) => boundary("withdraw", withdraw(ownership)),
      removed: (claim) => boundary("removed", removed(claim)),
      heldByDeployment: (input) =>
        boundary(
          "heldByDeployment",
          Effect.gen(function* () {
            if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200)
              return yield* Effect.fail(
                new NativeCatalogStoreError({
                  operation: "heldByDeployment",
                  code: "invalid-input",
                }),
              );
            const rows = yield* db
              .select()
              .from(publications)
              .where(
                and(
                  eq(publications.deploymentId, input.deploymentId),
                  sql`(${publications.state} in ('reserved','building','ready','retiring') or (${publications.state} = 'quarantined' and ${publications.reason} = 'native-removal-pending'))`,
                ),
              )
              .orderBy(asc(publications.createdAt), asc(publications.id))
              .limit(input.limit);
            return yield* Effect.forEach(rows, parseRow);
          }),
        ),
    });
  });

export const layer: Layer.Layer<NativePublicationRetentionRepo, never, SealantDB> = Layer.effect(
  NativePublicationRetentionRepo,
  make,
);
