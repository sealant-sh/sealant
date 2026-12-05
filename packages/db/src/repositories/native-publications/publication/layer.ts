import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  nativeArtifactConsumerSchema,
  nativeBuildRetryReasonSchema,
  nativeReopenReasonSchema,
  nativePublicationKeySchema,
  nativeConsumerStateSchema,
  type NativeArtifactConsumer,
  type NativeCatalogClaim,
  type NativePublication,
  type NativePublicationKey,
} from "@sealant/validators";
import { and, eq, ne, sql } from "drizzle-orm";
import { Effect, Layer, Result, Schema } from "effect";

import { SealantDB } from "../../../client/service.js";
import {
  nativePublicationConsumers as consumers,
  nativePublications as publications,
} from "../../../schema/native-publications.js";
import { deploymentCreateWallet, inWallet, recordedWallet } from "../../boat-wallets.js";
import {
  NativeCatalogStoreError,
  digest,
  scopeId,
  clearClaim,
  parseRow,
  checkPublication,
  consumerWhere,
  fence,
  boundary,
  makeQueries,
} from "../shared.js";
import { NativePublicationRepo } from "./service.js";

export const make: Effect.Effect<NativePublicationRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    const { lock } = makeQueries(db);

    const get = Effect.fnUntraced(function* (id: string) {
      const [row] = yield* db.select().from(publications).where(eq(publications.id, id));
      return row === undefined ? undefined : yield* parseRow(row);
    });

    const getActive = Effect.fnUntraced(function* (input: NativePublicationKey) {
      const key = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(nativePublicationKeySchema)(input),
        catch: () => new NativeCatalogStoreError({ operation: "getActive", code: "invalid-input" }),
      });
      // Only an image in the wallet the account creates in now: one elsewhere is not its to use.
      const current = (yield* deploymentCreateWallet(db, key.deploymentId)).wallet;
      if (current.kind === "unresolved") return undefined;
      const [row] = yield* db
        .select()
        .from(publications)
        .where(
          and(
            eq(publications.keyHash, digest(key)),
            sql`${publications.state} not in ('removed','superseded')`,
            inWallet(publications, current.wallet),
          ),
        )
        // A retiring one beside it is an old image's duplicate being removed: the other is the one.
        .orderBy(sql`${publications.state} = 'retiring'`)
        .limit(1);
      if (row === undefined) return undefined;
      const record = yield* parseRow(row);
      if (!isDeepStrictEqual(record.ownership.key, key))
        return yield* Effect.fail(
          new NativeCatalogStoreError({ operation: "getActive", code: "malformed-state" }),
        );
      return record;
    });

    const reserve = Effect.fnUntraced(function* (
      input: NativePublicationKey,
      consumerInput: NativeArtifactConsumer,
    ) {
      const parsed = yield* Effect.try({
        try: () => ({
          key: Schema.decodeUnknownSync(nativePublicationKeySchema)(input),
          consumer: Schema.decodeUnknownSync(nativeArtifactConsumerSchema)(consumerInput),
        }),
        catch: () => new NativeCatalogStoreError({ operation: "reserve", code: "invalid-input" }),
      });
      const { key, consumer } = parsed;
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          // A stored Boat account's images are reserved under its row, the row its removal and its
          // wallet change take `for update`: none is reserved, or built, once its removal was
          // asked, and each is recorded in the wallet the account creates in now. An account whose
          // wallet sealant has not resolved creates nothing. The install's own account has no row.
          const owner = yield* deploymentCreateWallet(db, key.deploymentId);
          if (owner.removing || owner.wallet.kind === "unresolved")
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "reserve", code: "account-unavailable" }),
            );
          const wallet = owner.wallet;
          // Serialize only this recipe. Publication locks still precede consumer locks,
          // as they do in release/retirement. Redelivery keeps its original binding.
          yield* db.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${"native-publication:" + digest(key)}, 0))`,
          );
          const [existingPin] = yield* db.select().from(consumers).where(consumerWhere(consumer));
          if (existingPin !== undefined) {
            const [owned] = yield* lock(existingPin.publicationId);
            const [pin] = yield* db
              .select()
              .from(consumers)
              .where(consumerWhere(consumer))
              .for("update");
            if (
              owned === undefined ||
              pin === undefined ||
              pin.publicationId !== owned.id ||
              !Result.isSuccess(Schema.decodeUnknownResult(nativeConsumerStateSchema)(pin.state))
            )
              return yield* Effect.fail(
                new NativeCatalogStoreError({ operation: "reserve", code: "consumer-conflict" }),
              );
            const record = yield* parseRow(owned);
            if (!isDeepStrictEqual(record.ownership.key, key))
              return yield* Effect.fail(
                new NativeCatalogStoreError({ operation: "reserve", code: "consumer-conflict" }),
              );
            if (pin.state === "released")
              return yield* Effect.fail(
                new NativeCatalogStoreError({ operation: "reserve", code: "consumer-released" }),
              );
            return record;
          }
          // The recipe's image in this wallet: one recorded in another wallet, or one sealant cannot
          // reach, is never used here; a launch builds its own.
          const [active] = yield* db
            .select()
            .from(publications)
            .where(
              and(
                eq(publications.keyHash, digest(key)),
                sql`${publications.state} not in ('removed','superseded')`,
                inWallet(publications, wallet.wallet),
              ),
            )
            // A retiring one beside it is an old image's duplicate being removed: the other is the one.
            .orderBy(sql`${publications.state} = 'retiring'`)
            .limit(1)
            .for("update");
          let row = active;
          let record = row === undefined ? undefined : yield* parseRow(row);
          if (record !== undefined && !isDeepStrictEqual(record.ownership.key, key))
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "reserve", code: "malformed-state" }),
            );
          // A first build that failed for a retryable reason is tried once more; a quarantine a
          // person may have fixed is tried once more each time it is reopened.
          const replace =
            record?.state === "quarantined" &&
            record.publication === null &&
            record.claim === null &&
            ((record.buildAttempt === 1 &&
              Result.isSuccess(
                Schema.decodeUnknownResult(nativeBuildRetryReasonSchema)(record.reason),
              )) ||
              (record.reopenedAt !== null &&
                Result.isSuccess(
                  Schema.decodeUnknownResult(nativeReopenReasonSchema)(record.reason),
                )));
          if (row === undefined || replace) {
            const predecessor = replace ? row : undefined;
            if (predecessor !== undefined) {
              yield* db
                .update(publications)
                .set({
                  state: "superseded",
                  generation: sql`${publications.generation} + 1`,
                  ...clearClaim,
                })
                .where(eq(publications.id, predecessor.id));
            }
            const [fresh] = yield* db
              .insert(publications)
              .values({
                id: randomUUID(),
                buildId: randomUUID(),
                keyHash: digest(key),
                keyPayload: key,
                deploymentId: key.deploymentId,
                scopeKind: key.scope.kind,
                scopeId: scopeId(key.scope),
                recipeHash: key.recipeHash,
                buildAttempt: predecessor === undefined ? 1 : 2,
                replacesPublicationId: predecessor?.id ?? null,
                ...recordedWallet(wallet),
              })
              .returning();
            row = fresh;
            record = row === undefined ? undefined : yield* parseRow(row);
          }
          if (row === undefined || record === undefined)
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "reserve", code: "malformed-state" }),
            );
          if (
            record.state === "retiring" ||
            (record.state === "quarantined" && record.reason === "native-removal-pending")
          )
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "reserve", code: "publication-removing" }),
            );
          yield* db
            .insert(consumers)
            .values({ ...consumer, publicationId: row.id })
            .onConflictDoNothing();
          const [pin] = yield* db
            .select()
            .from(consumers)
            .where(consumerWhere(consumer))
            .for("update");
          if (
            pin === undefined ||
            pin.publicationId !== row.id ||
            !Result.isSuccess(Schema.decodeUnknownResult(nativeConsumerStateSchema)(pin.state))
          )
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "reserve", code: "consumer-conflict" }),
            );
          if (pin.state === "released")
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "reserve", code: "consumer-released" }),
            );
          return record;
        }),
      );
    });

    const takeClaim = Effect.fnUntraced(function* (
      id: string,
      purpose: NativeCatalogClaim["purpose"],
      ttlMs: number,
    ) {
      if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 1800000)
        return yield* Effect.fail(
          new NativeCatalogStoreError({ operation: "claim", code: "invalid-input" }),
        );
      const eligible =
        purpose === "build"
          ? eq(publications.state, "reserved")
          : purpose === "remove"
            ? eq(publications.state, "retiring")
            : sql`(${publications.state} in ('reserved','building') or (${publications.state} = 'quarantined' and ${publications.reason} <> 'native-removal-pending'))`;
      const [row] = yield* db
        .update(publications)
        .set({
          claimToken: randomUUID(),
          claimPurpose: purpose,
          claimUntil: sql`clock_timestamp() + ${ttlMs} * interval '1 millisecond'`,
          generation: sql`${publications.generation} + 1`,
          ...(purpose === "build" ? { state: "building" } : {}),
        })
        .where(
          and(
            eq(publications.id, id),
            eligible,
            sql`(${publications.claimUntil} is null or ${publications.claimUntil} <= clock_timestamp())`,
          ),
        )
        .returning();
      return row === undefined ? undefined : ((yield* parseRow(row)).claim ?? undefined);
    });

    const publish = Effect.fnUntraced(function* (
      claim: NativeCatalogClaim,
      publication: NativePublication,
    ) {
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          const [row] = yield* lock(claim.publicationId);
          if (row === undefined)
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "publish", code: "stale-claim" }),
            );
          const record = yield* parseRow(row);
          if (
            record.reason === "native-removal-pending" ||
            (record.publication !== null && !isDeepStrictEqual(record.publication, publication))
          )
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "publish", code: "stale-claim" }),
            );
          yield* Effect.try({
            try: () => checkPublication(record.ownership, publication),
            catch: () =>
              new NativeCatalogStoreError({ operation: "publish", code: "malformed-state" }),
          });
          const allowed =
            claim.purpose === "reconcile"
              ? sql`${publications.state} in ('reserved','building','quarantined')`
              : eq(publications.state, "building");
          if (claim.purpose === "remove")
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "publish", code: "stale-claim" }),
            );
          const [updated] = yield* db
            .update(publications)
            .set({
              state: "ready",
              publication,
              readyAt: sql`now()`,
              reason: null,
              ...clearClaim,
            })
            .where(and(fence(claim), allowed))
            .returning();
          if (updated === undefined)
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "publish", code: "stale-claim" }),
            );
          return yield* parseRow(updated);
        }),
      );
    });

    const rejectReady = Effect.fnUntraced(function* (
      publication: NativePublication,
      reason: string,
    ) {
      if (!/^[a-z][a-z0-9_-]{0,127}$/.test(reason))
        return yield* Effect.fail(
          new NativeCatalogStoreError({ operation: "rejectReady", code: "invalid-input" }),
        );
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          const [row] = yield* lock(publication.publicationId);
          if (row === undefined) return;
          const record = yield* parseRow(row);
          if (record.state !== "ready" || !isDeepStrictEqual(record.publication, publication))
            return;
          yield* db
            .update(publications)
            .set({
              state: "quarantined",
              reason,
              generation: sql`${publications.generation} + 1`,
              ...clearClaim,
            })
            .where(eq(publications.id, row.id));
        }),
      );
    });

    const quarantine = Effect.fnUntraced(function* (claim: NativeCatalogClaim, reason: string) {
      if (!/^[a-z][a-z0-9_-]{0,127}$/.test(reason))
        return yield* Effect.fail(
          new NativeCatalogStoreError({ operation: "quarantine", code: "invalid-input" }),
        );
      const [updated] = yield* db
        .update(publications)
        .set({
          state: "quarantined",
          reason,
          generation: sql`${publications.generation} + 1`,
          ...clearClaim,
        })
        .where(and(fence(claim), ne(publications.state, "removed")))
        .returning({ id: publications.id });
      if (updated === undefined)
        return yield* Effect.fail(
          new NativeCatalogStoreError({ operation: "quarantine", code: "stale-claim" }),
        );
    });

    const wallet = Effect.fnUntraced(function* (id: string) {
      const [row] = yield* db
        .select({ wallet: publications.boatWallet, state: publications.boatWalletState })
        .from(publications)
        .where(eq(publications.id, id));
      if (row === undefined) return undefined;
      return row.state === "known"
        ? ({ state: "known", wallet: row.wallet } as const)
        : row.state === "unreachable"
          ? ({ state: "unreachable" } as const)
          : ({ state: "unknown" } as const);
    });
    return NativePublicationRepo.of({
      reserve: (key, consumer) => boundary("reserve", reserve(key, consumer)),
      getActive: (key) => boundary("getActive", getActive(key)),
      get: (id) => boundary("get", get(id)),
      claim: (id, purpose, ttlMs) => boundary("claim", takeClaim(id, purpose, ttlMs)),
      releaseClaim: (claim) =>
        boundary(
          "releaseClaim",
          db.update(publications).set(clearClaim).where(fence(claim)).pipe(Effect.asVoid),
        ),
      publish: (claim, publication) => boundary("publish", publish(claim, publication)),
      rejectReady: (publication, reason) =>
        boundary("rejectReady", rejectReady(publication, reason)),
      quarantine: (claim, reason) => boundary("quarantine", quarantine(claim, reason)),
      wallet: (id) => boundary("wallet", wallet(id)),
    });
  },
);

export const layer: Layer.Layer<NativePublicationRepo, never, SealantDB> = Layer.effect(
  NativePublicationRepo,
  make,
);
