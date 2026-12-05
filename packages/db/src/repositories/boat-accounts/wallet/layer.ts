import { and, asc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { boatAccounts, boatInstall, boatKeyProofs } from "../../../schema/boat-accounts.js";
import { boatRuns } from "../../../schema/boat-runs.js";
import { nativePublications } from "../../../schema/native-publications.js";
import { createWalletOf, inOtherWallet } from "../../boat-wallets.js";
import {
  BoatAccountStoreError,
  type BoatWalletOwner,
  type BoatWalletResolution,
  record,
  heldImage,
  imageBuildInFlight,
  unreachableImage,
  unreachableBuild,
  unreachableSeenRun,
  goneImage,
  goneImageRow,
  ownedRuns,
  proofAccount,
  unreachableRun,
  boundary,
  outstandingProof,
  makeQueries,
} from "../shared.js";
import { BoatWalletRepo, type BoatWalletRepoService } from "./service.js";

export const make: Effect.Effect<BoatWalletRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    const { lockOwner, ownerDeployment, locateImage } = makeQueries(db);

    const changeOrganization = Effect.fnUntraced(function* (
      owner: BoatWalletOwner,
      input: Parameters<BoatWalletRepoService["changeOrganization"]>[1],
    ) {
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          const locked = yield* lockOwner(owner);
          if (locked.row !== undefined && locked.row.removalRequestedAt !== null)
            return yield* Effect.fail(new BoatAccountStoreError({ code: "removing" }));
          if (locked.organization !== input.expected)
            return yield* Effect.fail(new BoatAccountStoreError({ code: "stale-revision" }));
          if (locked.organization === input.organization)
            return locked.row === undefined
              ? ({ kind: "unchanged" } as const)
              : ({ kind: "unchanged", account: record(locked.row) } as const);
          if ("install" in owner) {
            yield* db
              .update(boatInstall)
              .set({ organization: input.organization })
              .where(eq(boatInstall.id, "install"));
            return { kind: "changed" } as const;
          }
          const [updated] = yield* db
            .update(boatAccounts)
            .set({
              boatOrganization: input.organization,
              keyRevision: sql`${boatAccounts.keyRevision} + 1`,
            })
            .where(eq(boatAccounts.id, owner.accountId))
            .returning();
          if (updated === undefined)
            return yield* Effect.fail(new BoatAccountStoreError({ code: "unavailable" }));
          return { kind: "changed", account: record(updated) } as const;
        }),
      );
    });

    /** The wallet the owner creates in now, read without a lock. */
    const ownerWallet = (owner: BoatWalletOwner) =>
      Effect.gen(function* () {
        if ("accountId" in owner) {
          const [row] = yield* db
            .select({ organization: boatAccounts.boatOrganization, keyKind: boatAccounts.keyKind })
            .from(boatAccounts)
            .where(eq(boatAccounts.id, owner.accountId));
          return row === undefined ? undefined : createWalletOf(row.organization, row.keyKind);
        }
        const [row] = yield* db
          .select({ organization: boatInstall.organization, keyKind: boatInstall.keyKind })
          .from(boatInstall)
          .where(eq(boatInstall.id, "install"));
        return row === undefined ? undefined : createWalletOf(row.organization, row.keyKind);
      });

    const buildsElsewhere = Effect.fnUntraced(function* (owner: BoatWalletOwner) {
      const current = yield* ownerWallet(owner);
      if (current === undefined || current.kind === "unresolved") return [];
      const deploymentId = yield* ownerDeployment(owner);
      return yield* db
        .select({ publicationId: nativePublications.id, wallet: nativePublications.boatWallet })
        .from(nativePublications)
        .where(
          and(
            eq(nativePublications.deploymentId, deploymentId),
            imageBuildInFlight,
            inOtherWallet(nativePublications, current.wallet),
          ),
        )
        .orderBy(asc(nativePublications.id));
    });

    const imagesElsewhere = Effect.fnUntraced(function* (owner: BoatWalletOwner) {
      const current = yield* ownerWallet(owner);
      if (current === undefined || current.kind === "unresolved") return [];
      const deploymentId = yield* ownerDeployment(owner);
      const rows = yield* db
        .select({
          publicationId: nativePublications.id,
          name: sql<
            string | null
          >`${nativePublications.publication}->'snapshot'->'identity'->>'name'`,
          wallet: nativePublications.boatWallet,
        })
        .from(nativePublications)
        .where(
          and(
            eq(nativePublications.deploymentId, deploymentId),
            heldImage,
            inOtherWallet(nativePublications, current.wallet),
          ),
        )
        .orderBy(asc(nativePublications.id));
      return rows.flatMap((row) =>
        row.name === null
          ? []
          : [{ publicationId: row.publicationId, name: row.name, wallet: row.wallet }],
      );
    });

    const installWallet = Effect.fnUntraced(function* () {
      const [row] = yield* db
        .select({ organization: boatInstall.organization, keyKind: boatInstall.keyKind })
        .from(boatInstall)
        .where(eq(boatInstall.id, "install"));
      return row;
    });

    const listUnresolved = Effect.fnUntraced(function* () {
      const unknownRun = db
        .select({ one: sql`1` })
        .from(boatRuns)
        .where(
          and(
            eq(boatRuns.accountId, boatAccounts.id),
            isNull(boatRuns.absentAt),
            eq(boatRuns.boatWalletState, "unknown"),
          ),
        );
      const unknownImage = db
        .select({ one: sql`1` })
        .from(nativePublications)
        .where(
          and(
            eq(nativePublications.deploymentId, boatAccounts.deploymentId),
            eq(nativePublications.boatWalletState, "unknown"),
            sql`${nativePublications.state} not in ('removed','superseded')`,
          ),
        );
      const unknownProof = db
        .select({ one: sql`1` })
        .from(boatKeyProofs)
        .where(
          and(
            sql`${boatKeyProofs.account} = ${boatAccounts.id}::text`,
            eq(boatKeyProofs.boatWalletState, "unknown"),
            outstandingProof,
          ),
        );
      const relookImage = db
        .select({ one: sql`1` })
        .from(nativePublications)
        .where(
          and(
            eq(nativePublications.deploymentId, boatAccounts.deploymentId),
            or(unreachableImage, unreachableBuild),
          ),
        );
      const relookRun = db
        .select({ one: sql`1` })
        .from(boatRuns)
        .where(and(eq(boatRuns.accountId, boatAccounts.id), unreachableSeenRun));
      const rows = yield* db
        .select()
        .from(boatAccounts)
        .where(
          and(
            isNull(boatAccounts.removedAt),
            or(
              and(
                isNull(boatAccounts.boatOrganization),
                sql`${boatAccounts.keyKind} is distinct from 'organization'`,
              ),
              exists(unknownRun),
              exists(unknownImage),
              exists(unknownProof),
              exists(relookImage),
              exists(relookRun),
            ),
          ),
        )
        .orderBy(asc(boatAccounts.id));
      return rows.map(record);
    });

    const resolveWallets = Effect.fnUntraced(function* (
      owner: BoatWalletOwner,
      resolution: BoatWalletResolution,
    ) {
      const deploymentId = yield* ownerDeployment(owner);
      // Where each was found, onto rows whose wallet is still unknown: each object in a transaction
      // of its own under the owner's row, so one that cannot be recorded leaves the others recorded.
      const each = <A, E, R>(write: Effect.Effect<A, E, R>) =>
        db
          .transaction(() => Effect.flatMap(lockOwner(owner), () => write))
          .pipe(Effect.orElseSucceed(() => undefined));
      for (const run of resolution.runs)
        yield* each(
          "gone" in run
            ? // A VM Boat had reported past creation, read by id under every wallet and found under
              // none: Boat's word that it is gone, as its 404 under the recorded wallet is.
              db
                .update(boatRuns)
                .set({ absentBasis: "not-found" })
                .where(and(eq(boatRuns.runId, run.runId), ownedRuns(owner), unreachableSeenRun))
            : db
                .update(boatRuns)
                .set(
                  "unreachable" in run
                    ? unreachableRun
                    : { boatWallet: run.wallet, boatWalletState: "known" },
                )
                .where(
                  and(
                    eq(boatRuns.runId, run.runId),
                    ownedRuns(owner),
                    eq(boatRuns.boatWalletState, "unknown"),
                    isNull(boatRuns.absentAt),
                  ),
                ),
        );
      for (const image of resolution.images) {
        const where = and(
          eq(nativePublications.id, image.publicationId),
          eq(nativePublications.deploymentId, deploymentId),
        );
        yield* each(
          "unreachable" in image
            ? db
                .update(nativePublications)
                .set({ boatWallet: null, boatWalletState: "unreachable" })
                .where(and(where, eq(nativePublications.boatWalletState, "unknown")))
            : "gone" in image
              ? db
                  .update(nativePublications)
                  .set(goneImage)
                  .where(
                    and(
                      where,
                      goneImageRow,
                      inArray(nativePublications.boatWalletState, ["unknown", "unreachable"]),
                    ),
                  )
              : locateImage(where, image.wallet, ["unknown", "unreachable"]),
        );
      }
      // A build recorded unreachable is looked for again, by its own catalog, as one never found.
      for (const publicationId of resolution.builds ?? [])
        yield* each(
          db
            .update(nativePublications)
            .set({ boatWallet: null, boatWalletState: "unknown" })
            .where(
              and(
                eq(nativePublications.id, publicationId),
                eq(nativePublications.deploymentId, deploymentId),
                unreachableBuild,
              ),
            ),
        );
      for (const proof of resolution.proofs)
        yield* each(
          db
            .update(boatKeyProofs)
            .set(
              "unreachable" in proof
                ? { boatWallet: null, boatWalletState: "unreachable" }
                : { boatWallet: proof.wallet, boatWalletState: "known" },
            )
            .where(
              and(
                eq(boatKeyProofs.id, proof.id),
                eq(boatKeyProofs.account, proofAccount(owner)),
                eq(boatKeyProofs.boatWalletState, "unknown"),
              ),
            ),
        );
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          const locked = yield* lockOwner(owner);
          const pin = resolution.pin;
          if (pin === undefined) return "recorded" as const;
          if (createWalletOf(locked.organization, locked.keyKind).kind === "known")
            return "recorded" as const;
          // The pin is for what the account makes from now on. What it made before keeps its own
          // wallet, known or not, and is found one object at a time.
          if ("accountId" in owner)
            yield* db
              .update(boatAccounts)
              .set({
                boatOrganization: pin.organization,
                ...(pin.keyKind === null ? {} : { keyKind: pin.keyKind }),
                keyRevision: sql`${boatAccounts.keyRevision} + 1`,
              })
              .where(eq(boatAccounts.id, owner.accountId));
          else
            yield* db
              .update(boatInstall)
              .set({
                organization: pin.organization,
                ...(pin.keyKind === null ? {} : { keyKind: pin.keyKind }),
              })
              .where(eq(boatInstall.id, "install"));
          return "pinned" as const;
        }),
      );
    });
    return BoatWalletRepo.of({
      changeOrganization: (owner, input) => boundary(changeOrganization(owner, input)),
      buildsElsewhere: (owner) => boundary(buildsElsewhere(owner)),
      imagesElsewhere: (owner) => boundary(imagesElsewhere(owner)),
      installWallet: () => boundary(installWallet()),
      listUnresolved: () => boundary(listUnresolved()),
      resolveWallets: (owner, resolution) => boundary(resolveWallets(owner, resolution)),
    });
  },
);

export const layer: Layer.Layer<BoatWalletRepo, never, SealantDB> = Layer.effect(
  BoatWalletRepo,
  make,
);
