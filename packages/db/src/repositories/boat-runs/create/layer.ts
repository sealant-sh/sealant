import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  boatRunInputSchema,
  nativeConsumerStateSchema,
  nativePublicationKeySchema,
  nativePublicationSchema,
  type BoatRun,
  type BoatRunInput,
} from "@sealant/validators";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { Effect, Layer, Result, Schema } from "effect";

import { SealantDB } from "../../../client/service.js";
import { boatAccounts } from "../../../schema/boat-accounts.js";
import { boatRuns } from "../../../schema/boat-runs.js";
import {
  nativePublications,
  nativePublicationConsumers,
} from "../../../schema/native-publications.js";
import { workspaceRuntimeInstances } from "../../../schema/workspace-build-jobs.js";
import { createWalletOf, installCreateWallet, recordedWallet } from "../../boat-wallets.js";
import { BoatRunStoreError, stale, absent, boundary, one, makeQueries } from "../shared.js";
import { BoatRunCreateRepo } from "./service.js";

export const make: Effect.Effect<BoatRunCreateRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    const { get, required, runtimeOf } = makeQueries(db);

    const reserve = Effect.fnUntraced(function* (raw: BoatRunInput, manifestDigest: string) {
      const input = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(boatRunInputSchema)(raw),
        catch: () => new BoatRunStoreError({ code: "invalid-record" }),
      });
      const { consumer, publication, scope } = input;
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          // A run under a stored account takes its row first, the row the account's removal takes
          // `for update`: no run is reserved under an account whose removal was asked.
          if (input.accountId !== undefined) {
            const [account] = yield* db
              .select({
                deploymentId: boatAccounts.deploymentId,
                removalRequestedAt: boatAccounts.removalRequestedAt,
                organization: boatAccounts.boatOrganization,
                keyKind: boatAccounts.keyKind,
              })
              .from(boatAccounts)
              .where(eq(boatAccounts.id, input.accountId))
              .for("share");
            if (
              account === undefined ||
              account.removalRequestedAt !== null ||
              account.deploymentId !== input.deploymentId
            )
              return yield* Effect.fail(new BoatRunStoreError({ code: "account-unavailable" }));
          }
          // The wallet the run's VM is created in, and that every request about it names: the
          // account's pin, read under the row its wallet change takes `for update` (the install's own
          // key's from `boat_install`). An account whose wallet sealant has not resolved creates nothing.
          const wallet =
            input.accountId === undefined
              ? yield* installCreateWallet(db, input.deploymentId)
              : yield* Effect.map(
                  db
                    .select({
                      organization: boatAccounts.boatOrganization,
                      keyKind: boatAccounts.keyKind,
                    })
                    .from(boatAccounts)
                    .where(eq(boatAccounts.id, input.accountId)),
                  ([row]) => createWalletOf(row?.organization ?? null, row?.keyKind ?? null),
                );
          if (wallet.kind === "unresolved")
            return yield* Effect.fail(new BoatRunStoreError({ code: "account-unavailable" }));
          // The catalog uses this same lock order for release and retirement.
          const [owner] = yield* db
            .select()
            .from(nativePublications)
            .where(eq(nativePublications.id, publication.publicationId))
            .for("update");
          const [pin] = yield* db
            .select()
            .from(nativePublicationConsumers)
            .where(
              and(
                eq(nativePublicationConsumers.runId, consumer.runId),
                eq(nativePublicationConsumers.runtimeInstanceId, consumer.runtimeInstanceId),
              ),
            )
            .for("update");
          if (
            owner === undefined ||
            pin === undefined ||
            owner.state !== "ready" ||
            !Result.isSuccess(Schema.decodeUnknownResult(nativeConsumerStateSchema)(pin.state)) ||
            pin.state === "released" ||
            pin.publicationId !== publication.publicationId ||
            owner.deploymentId !== input.deploymentId ||
            !isDeepStrictEqual(
              Result.getOrUndefined(
                Schema.decodeUnknownResult(nativePublicationSchema)(owner.publication),
              ),
              publication,
            ) ||
            !isDeepStrictEqual(
              Result.getOrUndefined(
                Schema.decodeUnknownResult(nativePublicationKeySchema)(owner.keyPayload),
              )?.scope,
              scope,
            )
          )
            return yield* Effect.fail(new BoatRunStoreError({ code: "pin-unavailable" }));
          // The VM is created from the image's snapshot, which Boat finds only in the wallet the image
          // was made in: an image of another wallet (the account's changed since it was acquired) is
          // not this run's; the launch acquires one in the run's wallet.
          if (
            owner.boatWalletState === "known" &&
            wallet.kind === "known" &&
            owner.boatWallet !== wallet.wallet
          )
            return yield* Effect.fail(new BoatRunStoreError({ code: "pin-unavailable" }));
          yield* db
            .insert(boatRuns)
            .values({
              runId: consumer.runId,
              deploymentId: input.deploymentId,
              accountId: input.accountId ?? null,
              publicationId: publication.publicationId,
              workspaceId: input.workspaceId,
              launchAttemptId: input.launchAttemptId,
              manifestDigest,
              snapshotName: publication.snapshot.identity.name,
              resources: input.resources ?? null,
              idempotencyKey: randomUUID(),
              diskLineage: randomUUID(),
              ...recordedWallet(wallet),
            })
            .onConflictDoNothing();
          const saved = yield* get(consumer.runId);
          // Retries may not substitute another source, workspace or launch.
          if (
            saved === undefined ||
            saved.deploymentId !== input.deploymentId ||
            saved.accountId !== (input.accountId ?? null) ||
            saved.publicationId !== publication.publicationId ||
            saved.workspaceId !== input.workspaceId ||
            saved.launchAttemptId !== input.launchAttemptId ||
            saved.manifestDigest !== manifestDigest ||
            saved.snapshotName !== publication.snapshot.identity.name ||
            saved.resources !== (input.resources ?? null)
          )
            return yield* Effect.fail(new BoatRunStoreError({ code: "binding-conflict" }));
          // The worker records its selected adapter before dispatch. A matching pending row is
          // deliberately a no-op here: never overwrite its launch lease or repair a foreign binding.
          yield* db
            .insert(workspaceRuntimeInstances)
            .values({
              runId: consumer.runId,
              adapter: "boat",
              status: "pending",
              publicationId: publication.publicationId,
              publication,
              imageScope: scope,
              sourceKind: input.sourceKind,
              daemonImage: publication.evidence.runtime.source,
              daemonRecoveryBoot: publication.evidence.daemonRecovery === "supported",
            })
            .onConflictDoNothing();
          const [runtime] = yield* db
            .select()
            .from(workspaceRuntimeInstances)
            .where(eq(workspaceRuntimeInstances.runId, consumer.runId))
            .for("update");
          if (
            runtime === undefined ||
            runtime.adapter !== "boat" ||
            runtime.publicationId !== publication.publicationId ||
            !isDeepStrictEqual(runtime.publication, publication) ||
            !isDeepStrictEqual(runtime.imageScope, scope) ||
            runtime.sourceKind !== input.sourceKind ||
            runtime.resourceId !== saved.sandboxId
          )
            return yield* Effect.fail(new BoatRunStoreError({ code: "binding-conflict" }));
          return saved;
        }),
      );
    });

    const sameLaunch = Effect.fnUntraced(function* (input: BoatRunInput, manifestDigest: string) {
      const { consumer, publication } = input;
      const saved = yield* get(consumer.runId);
      // The publication's whole record, its scope and its source kind were frozen on the run's
      // runtime row when the run was reserved.
      const [runtime] = yield* db
        .select()
        .from(workspaceRuntimeInstances)
        .where(eq(workspaceRuntimeInstances.runId, consumer.runId));
      return (
        saved !== undefined &&
        runtime !== undefined &&
        saved.deploymentId === input.deploymentId &&
        saved.accountId === (input.accountId ?? null) &&
        saved.publicationId === publication.publicationId &&
        saved.workspaceId === input.workspaceId &&
        saved.launchAttemptId === input.launchAttemptId &&
        saved.manifestDigest === manifestDigest &&
        saved.snapshotName === publication.snapshot.identity.name &&
        saved.resources === (input.resources ?? null) &&
        runtime.adapter === "boat" &&
        isDeepStrictEqual(runtime.publication, publication) &&
        isDeepStrictEqual(runtime.imageScope, input.scope) &&
        runtime.sourceKind === input.sourceKind
      );
    });

    const issueCreate = Effect.fnUntraced(function* (runId: string) {
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          const before = yield* required(runId);
          const [source] = yield* db
            .select()
            .from(nativePublications)
            .where(eq(nativePublications.id, before.publicationId))
            .for("update");
          if (
            source === undefined ||
            source.state !== "ready" ||
            Result.getOrUndefined(
              Schema.decodeUnknownResult(nativePublicationSchema)(source.publication),
            )?.snapshot.identity.name !== before.snapshotName
          )
            return yield* Effect.fail(new BoatRunStoreError({ code: "pin-unavailable" }));
          const issued = yield* one(
            yield* db
              .update(boatRuns)
              .set({ createIssuedAt: sql`now()` })
              .where(
                and(
                  eq(boatRuns.runId, runId),
                  isNull(boatRuns.createIssuedAt),
                  isNull(boatRuns.sandboxId),
                  isNull(boatRuns.heldReason),
                  isNull(boatRuns.absentAt),
                  // Create is issued only for a launch still pending and not asked to stop.
                  runtimeOf(
                    eq(workspaceRuntimeInstances.status, "pending"),
                    isNull(workspaceRuntimeInstances.stopReason),
                    isNull(workspaceRuntimeInstances.resourceId),
                  ),
                ),
              )
              .returning(),
          );
          if (issued !== undefined) return issued;
          const [runtime] = yield* db
            .select()
            .from(workspaceRuntimeInstances)
            .where(eq(workspaceRuntimeInstances.runId, runId));
          return yield* Effect.fail(
            before.createIssuedAt === null &&
              before.heldReason === null &&
              before.absentAt === null &&
              !(
                runtime?.adapter === "boat" &&
                runtime.status === "pending" &&
                runtime.stopReason === null
              )
              ? new BoatRunStoreError({ code: "run-stopped" })
              : stale(),
          );
        }),
      );
    });

    const adopt = Effect.fnUntraced(function* (runId: string, sandboxId: string) {
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          const adopted = yield* one(
            yield* db
              .update(boatRuns)
              .set({ sandboxId, heldReason: null })
              .where(
                and(
                  eq(boatRuns.runId, runId),
                  isNull(boatRuns.sandboxId),
                  isNotNull(boatRuns.createIssuedAt),
                  isNull(boatRuns.absentAt),
                  // Only an unresolved create is ever adopted from held, when discovery finds its VM.
                  or(isNull(boatRuns.heldReason), eq(boatRuns.heldReason, "create-unresolved")),
                ),
              )
              .returning(),
          );
          if (adopted === undefined) return yield* Effect.fail(stale());
          const projected = yield* db
            .update(workspaceRuntimeInstances)
            .set({ resourceId: sandboxId, reference: `boat:${sandboxId}` })
            .where(
              and(
                eq(workspaceRuntimeInstances.runId, runId),
                eq(workspaceRuntimeInstances.adapter, "boat"),
                eq(workspaceRuntimeInstances.publicationId, adopted.publicationId),
                isNull(workspaceRuntimeInstances.resourceId),
              ),
            )
            .returning({ runId: workspaceRuntimeInstances.runId });
          if (projected.length === 0)
            return yield* Effect.fail(new BoatRunStoreError({ code: "run-stopped" }));
          return adopted;
        }),
      );
    });

    const hold = Effect.fnUntraced(function* (
      runId: string,
      reason: NonNullable<BoatRun["heldReason"]>,
      conflictingSandboxes: readonly string[] = [],
    ) {
      const held = yield* one(
        yield* db
          .update(boatRuns)
          .set({ heldReason: reason, conflictingSandboxes: [...conflictingSandboxes] })
          .where(
            and(
              eq(boatRuns.runId, runId),
              isNull(boatRuns.heldReason),
              isNull(boatRuns.absentAt),
              isNull(boatRuns.target),
              isNull(boatRuns.deletionClaimedAt),
              isNull(boatRuns.deletionOperationId),
              reason === "lifetime-unverified"
                ? isNotNull(boatRuns.sandboxId)
                : isNull(boatRuns.sandboxId),
              reason === "run-stopped"
                ? isNull(boatRuns.createIssuedAt)
                : isNotNull(boatRuns.createIssuedAt),
            ),
          )
          .returning(),
      );
      return held ?? (yield* Effect.fail(stale()));
    });

    const seen = Effect.fnUntraced(function* (runId: string, sandboxId: string, created: boolean) {
      if (created)
        yield* db
          .update(boatRuns)
          .set({ createdSeenAt: sql`now()` })
          .where(
            and(
              eq(boatRuns.runId, runId),
              eq(boatRuns.sandboxId, sandboxId),
              isNull(boatRuns.createdSeenAt),
              isNull(boatRuns.absentAt),
            ),
          );
      const run = yield* get(runId);
      if (run === undefined || run.sandboxId !== sandboxId)
        return yield* Effect.fail(new BoatRunStoreError({ code: "target-conflict" }));
      return run;
    });

    const recordNotFound = Effect.fnUntraced(function* (runId: string, sandboxId: string) {
      yield* db
        .update(boatRuns)
        .set(absent("not-found"))
        .where(
          and(
            eq(boatRuns.runId, runId),
            eq(boatRuns.sandboxId, sandboxId),
            isNull(boatRuns.absentAt),
            // A 404 is absence only for a VM Boat had reported past creation.
            isNotNull(boatRuns.createdSeenAt),
          ),
        );
      const run = yield* get(runId);
      if (run === undefined || run.sandboxId !== sandboxId)
        return yield* Effect.fail(new BoatRunStoreError({ code: "target-conflict" }));
      return run;
    });

    const recordNeverCreated = Effect.fnUntraced(function* (runId: string) {
      yield* db
        .update(boatRuns)
        .set(absent("never-created"))
        .where(
          and(eq(boatRuns.runId, runId), isNull(boatRuns.sandboxId), isNull(boatRuns.absentAt)),
        );
      const run = yield* get(runId);
      if (run?.absentBasis !== "never-created") return yield* Effect.fail(stale());
      return run;
    });

    // The first create's refusal and a replay's mark compete on the row: whichever commits first
    // wins. A marked replay keeps the run tracked; a recorded absence stops the replay.
    const recordFirstCreateRefused = Effect.fnUntraced(function* (runId: string) {
      yield* db
        .update(boatRuns)
        .set(absent("never-created"))
        .where(
          and(
            eq(boatRuns.runId, runId),
            isNull(boatRuns.sandboxId),
            isNull(boatRuns.absentAt),
            isNull(boatRuns.replayIssuedAt),
          ),
        );
      return yield* required(runId);
    });

    const markReplay = Effect.fnUntraced(function* (runId: string) {
      yield* db
        .update(boatRuns)
        .set({ replayIssuedAt: sql`coalesce(${boatRuns.replayIssuedAt}, now())` })
        .where(and(eq(boatRuns.runId, runId), isNull(boatRuns.absentAt)));
      return yield* required(runId);
    });
    return BoatRunCreateRepo.of({
      reserve: (input, manifestDigest) => boundary(reserve(input, manifestDigest)),
      sameLaunch: (input, manifestDigest) => boundary(sameLaunch(input, manifestDigest)),
      issueCreate: (runId) => boundary(issueCreate(runId)),
      adopt: (runId, sandboxId) => boundary(adopt(runId, sandboxId)),
      hold: (runId, reason, conflicting) => boundary(hold(runId, reason, conflicting)),
      seen: (runId, sandboxId, created) => boundary(seen(runId, sandboxId, created)),
      recordNotFound: (runId, sandboxId) => boundary(recordNotFound(runId, sandboxId)),
      recordNeverCreated: (runId) => boundary(recordNeverCreated(runId)),
      recordFirstCreateRefused: (runId) => boundary(recordFirstCreateRefused(runId)),
      markReplay: (runId) => boundary(markReplay(runId)),
    });
  },
);

export const layer: Layer.Layer<BoatRunCreateRepo, never, SealantDB> = Layer.effect(
  BoatRunCreateRepo,
  make,
);
