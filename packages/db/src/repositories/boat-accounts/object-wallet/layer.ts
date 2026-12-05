import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { boatKeyProofs } from "../../../schema/boat-accounts.js";
import { boatRuns } from "../../../schema/boat-runs.js";
import { nativePublications } from "../../../schema/native-publications.js";
import {
  type BoatWalletOwner,
  type BoatObjectRef,
  type BoatUnreachableObjects,
  type BoatUnknownObjects,
  imageBuildInFlight,
  unreachableImage,
  unreachableBuild,
  unreachableSeenRun,
  goneImage,
  goneImageRow,
  ownedRuns,
  proofAccount,
  unreachableRun,
  publicationName,
  boundary,
  outstandingProof,
  makeQueries,
} from "../shared.js";
import { BoatObjectWalletRepo } from "./service.js";

export const make: Effect.Effect<BoatObjectWalletRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    const { ownerDeployment, lockOwner, locateImage } = makeQueries(db);

    const unreachable = Effect.fnUntraced(function* (owner: BoatWalletOwner) {
      const deploymentId = yield* ownerDeployment(owner);
      const images = yield* db
        .select({ id: nativePublications.id, name: publicationName })
        .from(nativePublications)
        .where(
          and(
            eq(nativePublications.deploymentId, deploymentId),
            eq(nativePublications.boatWalletState, "unreachable"),
            sql`${nativePublications.state} not in ('removed','superseded')`,
          ),
        )
        .orderBy(asc(nativePublications.id));
      const runs = yield* db
        .select({ runId: boatRuns.runId })
        .from(boatRuns)
        .where(and(ownedRuns(owner), eq(boatRuns.absentBasis, "unreachable")))
        .orderBy(asc(boatRuns.runId));
      return {
        savedImages: images.flatMap((row) => (row.name === null ? [] : [row.name])),
        runs: runs.map((row) => row.runId),
        builds: images.flatMap((row) => (row.name === null ? [row.id] : [])),
      } satisfies BoatUnreachableObjects;
    });

    /** An owner's objects of unknown wallet that Boat may hold. */
    const unknownObjects = Effect.fnUntraced(function* (owner: BoatWalletOwner) {
      const deploymentId = yield* ownerDeployment(owner);
      const runs = yield* db
        .select({ runId: boatRuns.runId, sandboxId: boatRuns.sandboxId })
        .from(boatRuns)
        .where(
          and(ownedRuns(owner), isNull(boatRuns.absentAt), eq(boatRuns.boatWalletState, "unknown")),
        )
        .orderBy(asc(boatRuns.runId));
      const images = yield* db
        .select({
          publicationId: nativePublications.id,
          name: sql<
            string | null
          >`${nativePublications.publication}->'snapshot'->'identity'->>'name'`,
        })
        .from(nativePublications)
        .where(
          and(
            eq(nativePublications.deploymentId, deploymentId),
            eq(nativePublications.boatWalletState, "unknown"),
            isNotNull(nativePublications.publication),
            sql`${nativePublications.state} not in ('removed','superseded')`,
          ),
        )
        .orderBy(asc(nativePublications.id));
      const builds = yield* db
        .select({ id: nativePublications.id })
        .from(nativePublications)
        .where(
          and(
            eq(nativePublications.deploymentId, deploymentId),
            eq(nativePublications.boatWalletState, "unknown"),
            imageBuildInFlight,
          ),
        );
      const proofs = yield* db
        .select({
          id: boatKeyProofs.id,
          sandboxId: boatKeyProofs.sandboxId,
          createIssuedAt: boatKeyProofs.createIssuedAt,
          vmDeletedAt: boatKeyProofs.vmDeletedAt,
          snapshotName: boatKeyProofs.snapshotName,
          saveIssuedAt: boatKeyProofs.saveIssuedAt,
          snapshotDeletedAt: boatKeyProofs.snapshotDeletedAt,
        })
        .from(boatKeyProofs)
        .where(
          and(
            eq(boatKeyProofs.account, proofAccount(owner)),
            eq(boatKeyProofs.boatWalletState, "unknown"),
            outstandingProof,
          ),
        );
      const relookImages = yield* db
        .select({ publicationId: nativePublications.id, name: publicationName })
        .from(nativePublications)
        .where(
          and(
            eq(nativePublications.deploymentId, deploymentId),
            unreachableImage,
            isNotNull(nativePublications.publication),
          ),
        )
        .orderBy(asc(nativePublications.id));
      const relookBuilds = yield* db
        .select({ id: nativePublications.id })
        .from(nativePublications)
        .where(and(eq(nativePublications.deploymentId, deploymentId), unreachableBuild))
        .orderBy(asc(nativePublications.id));
      const relookRuns = yield* db
        .select({ runId: boatRuns.runId, sandboxId: boatRuns.sandboxId })
        .from(boatRuns)
        .where(and(ownedRuns(owner), unreachableSeenRun))
        .orderBy(asc(boatRuns.runId));
      return {
        liveRuns: runs,
        images: images.flatMap((row) =>
          row.name === null ? [] : [{ publicationId: row.publicationId, name: row.name }],
        ),
        relook: {
          images: relookImages.flatMap((row) =>
            row.name === null ? [] : [{ publicationId: row.publicationId, name: row.name }],
          ),
          builds: relookBuilds.map((row) => row.id),
          runs: relookRuns.flatMap((row) =>
            row.sandboxId === null ? [] : [{ runId: row.runId, sandboxId: row.sandboxId }],
          ),
        },
        builds: builds.map((row) => row.id),
        proofs: proofs.map((row) => ({
          id: row.id,
          sandboxId: row.createIssuedAt !== null && row.vmDeletedAt === null ? row.sandboxId : null,
          snapshotName:
            row.saveIssuedAt !== null && row.snapshotDeletedAt === null ? row.snapshotName : null,
        })),
      } satisfies BoatUnknownObjects;
    });

    /** The rows of the owner's that name an object, per table. */
    const objectRows = (owner: BoatWalletOwner, ref: BoatObjectRef) =>
      Effect.gen(function* () {
        const deploymentId = yield* ownerDeployment(owner);
        const run =
          "sandbox" in ref
            ? eq(boatRuns.sandboxId, ref.sandbox)
            : "deletion" in ref
              ? eq(boatRuns.deletionOperationId, ref.deletion)
              : "run" in ref
                ? eq(boatRuns.runId, ref.run)
                : undefined;
        const proof =
          "sandbox" in ref
            ? eq(boatKeyProofs.sandboxId, ref.sandbox)
            : "snapshot" in ref
              ? eq(boatKeyProofs.snapshotName, ref.snapshot)
              : undefined;
        const image =
          "snapshot" in ref
            ? sql`${publicationName} = ${ref.snapshot}`
            : "publication" in ref
              ? eq(nativePublications.id, ref.publication)
              : undefined;
        return {
          runs: run === undefined ? undefined : and(run, ownedRuns(owner)),
          proofs:
            proof === undefined
              ? undefined
              : and(proof, eq(boatKeyProofs.account, proofAccount(owner))),
          images:
            image === undefined
              ? undefined
              : and(image, eq(nativePublications.deploymentId, deploymentId)),
        };
      });

    const objectWallet = Effect.fnUntraced(function* (owner: BoatWalletOwner, ref: BoatObjectRef) {
      const where = yield* objectRows(owner, ref);
      const states: { readonly wallet: string | null; readonly state: string }[] = [
        ...(where.runs === undefined
          ? []
          : yield* db
              .select({ wallet: boatRuns.boatWallet, state: boatRuns.boatWalletState })
              .from(boatRuns)
              .where(where.runs)),
        ...(where.proofs === undefined
          ? []
          : yield* db
              .select({ wallet: boatKeyProofs.boatWallet, state: boatKeyProofs.boatWalletState })
              .from(boatKeyProofs)
              .where(where.proofs)),
        ...(where.images === undefined
          ? []
          : yield* db
              .select({
                wallet: nativePublications.boatWallet,
                state: nativePublications.boatWalletState,
              })
              .from(nativePublications)
              .where(where.images)),
      ];
      // One object, one wallet: the first row that knows it names it; else any row not knowing it.
      const known = states.find((each) => each.state === "known");
      if (known !== undefined) return { kind: "known", wallet: known.wallet } as const;
      if (states.some((each) => each.state === "unknown")) return { kind: "unknown" } as const;
      if (states.length > 0) return { kind: "unreachable" } as const;
      return { kind: "unrecorded" } as const;
    });

    const recordObjectWallet = Effect.fnUntraced(function* (
      owner: BoatWalletOwner,
      ref: BoatObjectRef,
      found: { readonly wallet: string | null } | "unreachable" | "gone",
    ) {
      const where = yield* objectRows(owner, ref);
      if (found === "gone") {
        // Only a saved image is recorded gone here; a run's VM is by its own 404 (`boat_runs`).
        if (where.images !== undefined)
          yield* db
            .update(nativePublications)
            .set(goneImage)
            .where(
              and(where.images, goneImageRow, eq(nativePublications.boatWalletState, "unknown")),
            );
        return;
      }
      const known = found === "unreachable" ? undefined : found.wallet;
      const set =
        found === "unreachable"
          ? ({ boatWallet: null, boatWalletState: "unreachable" } as const)
          : ({ boatWallet: known ?? null, boatWalletState: "known" } as const);
      yield* db.transaction(() =>
        Effect.gen(function* () {
          // The row a launch's reservation reads `for share`: no image is reserved meanwhile.
          yield* lockOwner(owner);
          if (where.runs !== undefined)
            yield* db
              .update(boatRuns)
              .set(found === "unreachable" ? unreachableRun : set)
              .where(
                and(
                  where.runs,
                  eq(boatRuns.boatWalletState, "unknown"),
                  ...(found === "unreachable" ? [isNull(boatRuns.absentAt)] : []),
                ),
              );
          if (where.proofs !== undefined)
            yield* db
              .update(boatKeyProofs)
              .set(set)
              .where(and(where.proofs, eq(boatKeyProofs.boatWalletState, "unknown")));
          if (where.images !== undefined)
            yield* found === "unreachable"
              ? db
                  .update(nativePublications)
                  .set(set)
                  .where(and(where.images, eq(nativePublications.boatWalletState, "unknown")))
              : locateImage(where.images, found.wallet);
        }),
      );
    });
    return BoatObjectWalletRepo.of({
      unreachable: (owner) => boundary(unreachable(owner)),
      unknownObjects: (owner) => boundary(unknownObjects(owner)),
      objectWallet: (owner, ref) => boundary(objectWallet(owner, ref)),
      recordObjectWallet: (owner, ref, found) => boundary(recordObjectWallet(owner, ref, found)),
    });
  },
);

export const layer: Layer.Layer<BoatObjectWalletRepo, never, SealantDB> = Layer.effect(
  BoatObjectWalletRepo,
  make,
);
