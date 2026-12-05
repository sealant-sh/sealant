import { and, desc, eq, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import { boatAccounts, boatKeyProofs } from "../../schema/boat-accounts.js";
import { createWalletOf, installCreateWallet } from "../boat-wallets.js";
import {
  type BoatKeyProofRecord,
  BoatKeyProofRepo,
  type BoatKeyProofRepoService,
  BoatKeyProofStoreError,
  type Failing,
} from "./service.js";

type ProofRow = typeof boatKeyProofs.$inferSelect;

const toRecord = ({ boatWallet, boatWalletState, ...row }: ProofRow): BoatKeyProofRecord => ({
  ...row,
  wallet: boatWalletState === "known" ? boatWallet : undefined,
});

const boundary = <A, E>(effect: Effect.Effect<A, E>): Failing<A> =>
  effect.pipe(Effect.mapError(() => new BoatKeyProofStoreError({ code: "unavailable" })));

const make: Effect.Effect<BoatKeyProofRepoService, never, SealantDB> = Effect.gen(function* () {
  const db = yield* SealantDB;
  const set = (id: string, values: Partial<typeof boatKeyProofs.$inferInsert>) =>
    boundary(
      db.update(boatKeyProofs).set(values).where(eq(boatKeyProofs.id, id)).pipe(Effect.asVoid),
    );
  return BoatKeyProofRepo.of({
    // Recorded in the wallet the account creates in now, read under the row its wallet change
    // takes `for update`; a client that names another (the wallet changed since it was opened)
    // starts nothing. A change is refused while the check is outstanding.
    start: ({ wallet, ...input }) =>
      boundary(
        db.transaction(() =>
          Effect.gen(function* () {
            const current =
              input.account === "default"
                ? yield* installCreateWallet(db)
                : yield* db
                    .select({
                      organization: boatAccounts.boatOrganization,
                      keyKind: boatAccounts.keyKind,
                    })
                    .from(boatAccounts)
                    .where(eq(boatAccounts.id, input.account))
                    .for("share")
                    .pipe(
                      // No such account (a test's): nothing to name, as for an install with none.
                      Effect.map(([row]) =>
                        row === undefined
                          ? ({ kind: "known", wallet: null } as const)
                          : createWalletOf(row.organization, row.keyKind),
                      ),
                    );
            if (current.kind !== "known" || current.wallet !== wallet)
              return "wallet-changed" as const;
            const rows = yield* db
              .insert(boatKeyProofs)
              .values({ ...input, boatWallet: wallet, boatWalletState: "known" })
              .onConflictDoNothing()
              .returning({ id: boatKeyProofs.id });
            return rows.length === 0 ? ("running" as const) : ("started" as const);
          }),
        ),
      ),
    createIssued: (id, at) => set(id, { createIssuedAt: at }),
    sandboxSeen: (id, sandboxId) => set(id, { sandboxId }),
    saveIssued: (id, at) => set(id, { saveIssuedAt: at }),
    vmDeleted: (id, at) => set(id, { vmDeletedAt: at }),
    snapshotDeleted: (id, at) => set(id, { snapshotDeletedAt: at }),
    // Only a check still unfinished: one the sweep already settled keeps the sweep's result.
    finish: (id, input) =>
      boundary(
        db
          .update(boatKeyProofs)
          .set({ finishedAt: input.at, result: input.result, cleanupPending: input.cleanupPending })
          .where(and(eq(boatKeyProofs.id, id), isNull(boatKeyProofs.finishedAt)))
          .pipe(Effect.asVoid),
      ),
    toSweep: (now) =>
      boundary(
        db
          .select()
          .from(boatKeyProofs)
          .where(
            and(
              or(
                and(isNull(boatKeyProofs.finishedAt), lt(boatKeyProofs.claimedUntil, now)),
                eq(boatKeyProofs.cleanupPending, true),
              ),
              // Boat has what it made in none of the key's wallets: nothing is left to delete.
              ne(boatKeyProofs.boatWalletState, "unreachable"),
            ),
          )
          .orderBy(boatKeyProofs.startedAt)
          .limit(20)
          .pipe(Effect.map((rows) => rows.map(toRecord))),
      ),
    settle: (id, input) =>
      boundary(
        db
          .update(boatKeyProofs)
          .set({
            cleanupPending: false,
            finishedAt: sql`coalesce(${boatKeyProofs.finishedAt}, ${input.at.toISOString()}::timestamptz)`,
            result: sql`coalesce(${boatKeyProofs.result}, ${JSON.stringify(input.result)}::jsonb)`,
          })
          .where(eq(boatKeyProofs.id, id))
          .pipe(Effect.asVoid),
      ),
    latest: () =>
      boundary(
        db
          .selectDistinctOn([boatKeyProofs.account])
          .from(boatKeyProofs)
          .where(and(isNotNull(boatKeyProofs.finishedAt), isNotNull(boatKeyProofs.result)))
          .orderBy(boatKeyProofs.account, desc(boatKeyProofs.finishedAt))
          .pipe(Effect.map((rows) => new Map(rows.map((row) => [row.account, toRecord(row)])))),
      ),
    outstanding: (account) =>
      boundary(
        db
          .select()
          .from(boatKeyProofs)
          .where(
            and(
              eq(boatKeyProofs.account, account),
              or(isNull(boatKeyProofs.finishedAt), eq(boatKeyProofs.cleanupPending, true)),
              // Boat has what it made in no wallet the key can bill: finished, as the sweep reads it.
              ne(boatKeyProofs.boatWalletState, "unreachable"),
            ),
          )
          .orderBy(boatKeyProofs.startedAt)
          .pipe(Effect.map((rows) => rows.map(toRecord))),
      ),
    get: (id) =>
      boundary(
        db
          .select()
          .from(boatKeyProofs)
          .where(eq(boatKeyProofs.id, id))
          .pipe(Effect.map((rows) => (rows[0] === undefined ? undefined : toRecord(rows[0])))),
      ),
  });
});

export const layer: Layer.Layer<BoatKeyProofRepo, never, SealantDB> = Layer.effect(
  BoatKeyProofRepo,
  make,
);
