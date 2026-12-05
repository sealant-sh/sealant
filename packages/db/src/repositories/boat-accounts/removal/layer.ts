import { and, asc, count, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { boatAccounts, boatKeyProofs } from "../../../schema/boat-accounts.js";
import { boatRuns } from "../../../schema/boat-runs.js";
import { nativePublications } from "../../../schema/native-publications.js";
import { BoatAccountStoreError, record, heldImage, boundary } from "../shared.js";
import { BoatAccountRemovalRepo } from "./service.js";

export const make: Effect.Effect<BoatAccountRemovalRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    const liveSandboxes = Effect.fnUntraced(function* (id: string) {
      const rows = yield* db
        .select({
          runId: boatRuns.runId,
          sandboxId: boatRuns.sandboxId,
          wallet: boatRuns.boatWallet,
          walletState: boatRuns.boatWalletState,
        })
        .from(boatRuns)
        .where(
          and(eq(boatRuns.accountId, id), isNull(boatRuns.absentAt), isNotNull(boatRuns.sandboxId)),
        )
        .orderBy(asc(boatRuns.runId));
      return rows.flatMap((row) =>
        row.sandboxId === null
          ? []
          : [
              {
                runId: row.runId,
                sandboxId: row.sandboxId,
                wallet: row.walletState === "known" ? row.wallet : undefined,
              },
            ],
      );
    });

    const heldImages = Effect.fnUntraced(function* (id: string) {
      const rows = yield* db
        .select({
          name: sql<
            string | null
          >`${nativePublications.publication}->'snapshot'->'identity'->>'name'`,
          wallet: nativePublications.boatWallet,
          walletState: nativePublications.boatWalletState,
        })
        .from(nativePublications)
        .innerJoin(boatAccounts, eq(boatAccounts.deploymentId, nativePublications.deploymentId))
        .where(
          and(
            eq(boatAccounts.id, id),
            isNotNull(nativePublications.publication),
            heldImage,
            // One Boat has in no wallet the key can bill gates nothing (it is reported).
            sql`${nativePublications.boatWalletState} <> 'unreachable'`,
          ),
        )
        .orderBy(asc(nativePublications.id));
      return rows.flatMap((row) =>
        row.name === null
          ? []
          : [{ name: row.name, wallet: row.walletState === "known" ? row.wallet : undefined }],
      );
    });

    const unresolvedCreates = Effect.fnUntraced(function* (id: string) {
      const [row] = yield* db
        .select({ value: count() })
        .from(boatRuns)
        .where(
          and(
            eq(boatRuns.accountId, id),
            isNull(boatRuns.absentAt),
            isNull(boatRuns.sandboxId),
            isNotNull(boatRuns.createIssuedAt),
          ),
        );
      return row?.value ?? 0;
    });

    const requestRemoval = Effect.fnUntraced(function* (id: string) {
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          // The same row a reservation under the account reads `for share`: one of the two waits.
          const [row] = yield* db
            .select()
            .from(boatAccounts)
            .where(eq(boatAccounts.id, id))
            .for("update");
          if (row === undefined || row.removedAt !== null)
            return yield* Effect.fail(new BoatAccountStoreError({ code: "not-found" }));
          const [runs] = yield* db
            .select({ value: count() })
            .from(boatRuns)
            .where(and(eq(boatRuns.accountId, id), isNull(boatRuns.absentAt)));
          const [builds] = yield* db
            .select({ value: count() })
            .from(nativePublications)
            .where(
              and(
                eq(nativePublications.deploymentId, row.deploymentId),
                inArray(nativePublications.state, ["reserved", "building"]),
                sql`${nativePublications.boatWalletState} <> 'unreachable'`,
              ),
            );
          const liveRuns = runs?.value ?? 0;
          const buildsInFlight = builds?.value ?? 0;
          if (liveRuns > 0 || buildsInFlight > 0)
            return { kind: "in-use", liveRuns, buildsInFlight } as const;
          if (row.removalRequestedAt !== null)
            return { kind: "requested", account: record(row) } as const;
          const [updated] = yield* db
            .update(boatAccounts)
            .set({ removalRequestedAt: sql`now()` })
            .where(eq(boatAccounts.id, id))
            .returning();
          if (updated === undefined)
            return yield* Effect.fail(new BoatAccountStoreError({ code: "unavailable" }));
          return { kind: "requested", account: record(updated) } as const;
        }),
      );
    });

    const listRemoving = Effect.fnUntraced(function* () {
      const rows = yield* db
        .select()
        .from(boatAccounts)
        .where(and(isNotNull(boatAccounts.removalRequestedAt), isNull(boatAccounts.removedAt)))
        .orderBy(asc(boatAccounts.id));
      return rows.map(record);
    });

    const finishRemoval = Effect.fnUntraced(function* (id: string) {
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          // The row a run's or an image's reservation reads `for share`: nothing new can be
          // reserved under the account while this decides.
          const [row] = yield* db
            .select()
            .from(boatAccounts)
            .where(eq(boatAccounts.id, id))
            .for("update");
          if (row?.removedAt != null) return "removed" as const;
          if (row === undefined || row.removalRequestedAt === null)
            return yield* Effect.fail(new BoatAccountStoreError({ code: "not-found" }));
          const [runs] = yield* db
            .select({ value: count() })
            .from(boatRuns)
            .where(and(eq(boatRuns.accountId, id), isNull(boatRuns.absentAt)));
          const [images] = yield* db
            .select({ value: count() })
            .from(nativePublications)
            .where(
              and(
                eq(nativePublications.deploymentId, row.deploymentId),
                sql`(${nativePublications.state} in ('reserved','building','ready','retiring') or (${nativePublications.state} = 'quarantined' and ${nativePublications.reason} = 'native-removal-pending'))`,
                // One Boat has in none of the key's wallets cannot be removed by sealant; it is reported,
                // and does not hold the removal.
                sql`${nativePublications.boatWalletState} <> 'unreachable'`,
              ),
            );
          const [proofs] = yield* db
            .select({ value: count() })
            .from(boatKeyProofs)
            .where(
              and(
                eq(boatKeyProofs.account, id),
                or(isNull(boatKeyProofs.finishedAt), eq(boatKeyProofs.cleanupPending, true)),
                ne(boatKeyProofs.boatWalletState, "unreachable"),
              ),
            );
          // Boat may still hold something under the key: it is not erased.
          if ((runs?.value ?? 0) > 0 || (images?.value ?? 0) > 0 || (proofs?.value ?? 0) > 0)
            return "held" as const;
          yield* db
            .update(boatAccounts)
            .set({ removedAt: sql`now()`, sealedKey: null, keyId: null })
            .where(eq(boatAccounts.id, id));
          return "removed" as const;
        }),
      );
    });
    return BoatAccountRemovalRepo.of({
      liveSandboxes: (id) => boundary(liveSandboxes(id)),
      heldImages: (id) => boundary(heldImages(id)),
      unresolvedCreates: (id) => boundary(unresolvedCreates(id)),
      requestRemoval: (id) => boundary(requestRemoval(id)),
      listRemoving: () => boundary(listRemoving()),
      finishRemoval: (id) => boundary(finishRemoval(id)),
    });
  },
);

export const layer: Layer.Layer<BoatAccountRemovalRepo, never, SealantDB> = Layer.effect(
  BoatAccountRemovalRepo,
  make,
);
