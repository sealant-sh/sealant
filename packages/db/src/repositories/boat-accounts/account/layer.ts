import { and, asc, count, eq, exists, isNull, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import {
  boatAccounts,
  boatInstall,
  boatKeyProofs,
  type BoatAccountRow,
} from "../../../schema/boat-accounts.js";
import { boatRuns } from "../../../schema/boat-runs.js";
import {
  BoatAccountStoreError,
  boatAccountDeploymentId,
  boatAccountBuilderOwner,
  record,
  proofOutstanding,
  boundary,
} from "../shared.js";
import { BoatAccountRepo, type BoatAccountRepoService } from "./service.js";

const one = (rows: readonly BoatAccountRow[]) =>
  rows[0] === undefined ? undefined : record(rows[0]);

export const make: Effect.Effect<BoatAccountRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    const create = Effect.fnUntraced(function* (
      input: Parameters<BoatAccountRepoService["create"]>[0],
    ) {
      const label = input.label.trim();
      if (label.length === 0 || label.length > 200)
        return yield* Effect.fail(new BoatAccountStoreError({ code: "invalid-record" }));
      const [row] = yield* db
        .insert(boatAccounts)
        .values({
          id: input.id,
          label,
          deploymentId: boatAccountDeploymentId(input.id),
          builderOwner: boatAccountBuilderOwner(input.id),
          sealedKey: input.sealedKey,
          keyId: input.keyId,
          boatOrganization: input.organization ?? null,
          keyKind: input.keyKind,
        })
        .returning();
      if (row === undefined)
        return yield* Effect.fail(new BoatAccountStoreError({ code: "unavailable" }));
      return record(row);
    });

    const get = Effect.fnUntraced(function* (id: string) {
      return one(yield* db.select().from(boatAccounts).where(eq(boatAccounts.id, id)));
    });

    const getByDeployment = Effect.fnUntraced(function* (deploymentId: string) {
      return one(
        yield* db.select().from(boatAccounts).where(eq(boatAccounts.deploymentId, deploymentId)),
      );
    });

    const list = Effect.fnUntraced(function* () {
      const rows = yield* db
        .select()
        .from(boatAccounts)
        .where(isNull(boatAccounts.removedAt))
        .orderBy(asc(boatAccounts.createdAt), asc(boatAccounts.id));
      return rows.map(record);
    });

    const sealedKey = Effect.fnUntraced(function* (id: string) {
      const [row] = yield* db
        .select({
          sealedKey: boatAccounts.sealedKey,
          keyId: boatAccounts.keyId,
          keyRevision: boatAccounts.keyRevision,
          organization: boatAccounts.boatOrganization,
          keyKind: boatAccounts.keyKind,
        })
        .from(boatAccounts)
        .where(and(eq(boatAccounts.id, id), isNull(boatAccounts.removedAt)));
      if (row === undefined || row.sealedKey === null || row.keyId === null) return undefined;
      return {
        sealedKey: row.sealedKey,
        keyId: row.keyId,
        keyRevision: row.keyRevision,
        organization: row.organization,
        keyKind: row.keyKind,
      };
    });

    const keyRevision = Effect.fnUntraced(function* (id: string) {
      const [row] = yield* db
        .select({ keyRevision: boatAccounts.keyRevision })
        .from(boatAccounts)
        .where(and(eq(boatAccounts.id, id), isNull(boatAccounts.removedAt)));
      return row?.keyRevision;
    });

    const rotate = Effect.fnUntraced(function* (
      id: string,
      input: Parameters<BoatAccountRepoService["rotate"]>[1],
    ) {
      const [row] = yield* db
        .update(boatAccounts)
        .set({
          sealedKey: input.sealedKey,
          keyId: input.keyId,
          keyRevision: sql`${boatAccounts.keyRevision} + 1`,
          keyRotatedAt: sql`now()`,
        })
        .where(
          and(
            eq(boatAccounts.id, id),
            eq(boatAccounts.keyRevision, input.revision),
            isNull(boatAccounts.removalRequestedAt),
            // A full check that Boat may still hold something of keeps the key that can clean it up.
            sql`not exists (${proofOutstanding(id)})`,
          ),
        )
        .returning();
      if (row !== undefined) return record(row);
      const now = yield* get(id);
      if (now === undefined || now.removedAt !== null)
        return yield* Effect.fail(new BoatAccountStoreError({ code: "not-found" }));
      const [held] = yield* db
        .select({ value: count() })
        .from(boatKeyProofs)
        .where(
          and(
            eq(boatKeyProofs.account, id),
            or(isNull(boatKeyProofs.finishedAt), eq(boatKeyProofs.cleanupPending, true)),
          ),
        );
      if ((held?.value ?? 0) > 0)
        return yield* Effect.fail(new BoatAccountStoreError({ code: "proof-outstanding" }));
      return yield* Effect.fail(
        new BoatAccountStoreError({
          code: now.removalRequestedAt === null ? "stale-revision" : "removing",
        }),
      );
    });

    const setKeyKind = Effect.fnUntraced(function* (
      id: string,
      keyKind: "personal" | "organization",
    ) {
      if (id === "default") {
        yield* db
          .insert(boatInstall)
          .values({ id: "install", keyKind })
          .onConflictDoUpdate({ target: boatInstall.id, set: { keyKind } });
        return;
      }
      yield* db.update(boatAccounts).set({ keyKind }).where(eq(boatAccounts.id, id));
    });

    const listWithRuns = Effect.fnUntraced(function* () {
      const rows = yield* db
        .select()
        .from(boatAccounts)
        .where(
          and(
            isNull(boatAccounts.removedAt),
            exists(
              db
                .select({ one: sql`1` })
                .from(boatRuns)
                .where(eq(boatRuns.accountId, boatAccounts.id)),
            ),
          ),
        )
        .orderBy(asc(boatAccounts.id));
      return rows.map(record);
    });
    return BoatAccountRepo.of({
      create: (input) => boundary(create(input)),
      get: (id) => boundary(get(id)),
      getByDeployment: (deploymentId) => boundary(getByDeployment(deploymentId)),
      list: () => boundary(list()),
      sealedKey: (id) => boundary(sealedKey(id)),
      keyRevision: (id) => boundary(keyRevision(id)),
      rotate: (id, input) => boundary(rotate(id, input)),
      setKeyKind: (id, keyKind) => boundary(setKeyKind(id, keyKind)),
      listWithRuns: () => boundary(listWithRuns()),
    });
  },
);

export const layer: Layer.Layer<BoatAccountRepo, never, SealantDB> = Layer.effect(
  BoatAccountRepo,
  make,
);
