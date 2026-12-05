import { canonicalRevocationHost } from "@sealant/api-contracts";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import { workspaces } from "../../schema/control-plane.js";
import { workspaceRuntimeInstances } from "../../schema/workspace-build-jobs.js";
import {
  workspaceEgressPolicies,
  workspaceEgressProxies,
  workspaceEgressRevocations,
} from "../../schema/workspace-egress.js";
import {
  tombstonesOf,
  WorkspaceEgressRepo,
  WorkspaceEgressRepoError,
  type WorkspaceEgressRepoService,
} from "./service.js";

const withRepoError = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.mapError(
      (cause) =>
        new WorkspaceEgressRepoError({
          operation,
          message: cause instanceof Error ? cause.message : `${operation} failed.`,
        }),
    ),
  );

/** The runtime statuses whose executor may be running, so its proxy needs keeping alive. */
const LIVE_STATUSES = ["pending", "running", "ready"] as const;

const make: Effect.Effect<WorkspaceEgressRepoService, never, SealantDB> = Effect.gen(function* () {
  const db = yield* SealantDB;

  const getPolicy = (workspaceId: string) =>
    withRepoError(
      "getPolicy",
      db
        .select()
        .from(workspaceEgressPolicies)
        .where(eq(workspaceEgressPolicies.workspaceId, workspaceId))
        .pipe(Effect.map(([row]) => row)),
    );

  const listRevocations = (workspaceId: string) =>
    withRepoError(
      "listRevocations",
      db
        .select()
        .from(workspaceEgressRevocations)
        .where(eq(workspaceEgressRevocations.workspaceId, workspaceId))
        .orderBy(asc(workspaceEgressRevocations.id)),
    );

  return WorkspaceEgressRepo.of({
    getPolicy,
    listRevocations,
    putPolicy: (input) =>
      withRepoError(
        "putPolicy",
        db.transaction(() =>
          Effect.gen(function* () {
            const [row] = yield* db
              .insert(workspaceEgressPolicies)
              .values({
                workspaceId: input.workspaceId,
                networkPolicy: input.networkPolicy ?? null,
                brokeredSecrets: input.brokeredSecrets,
                brokeredValuesSealed: input.brokeredValuesSealed ?? null,
                encryptionKeyId: input.encryptionKeyId ?? null,
                // A first write is revision 1: a run launched with no stored policy confirmed 0,
                // so the sweep pushes this one even when the API's own push did not land.
                policyRevision: 1,
              })
              .onConflictDoUpdate({
                target: workspaceEgressPolicies.workspaceId,
                set: {
                  networkPolicy: input.networkPolicy ?? null,
                  brokeredSecrets: input.brokeredSecrets,
                  brokeredValuesSealed: input.brokeredValuesSealed ?? null,
                  encryptionKeyId: input.encryptionKeyId ?? null,
                  policyRevision: sql`${workspaceEgressPolicies.policyRevision} + 1`,
                  updatedAt: new Date(),
                },
              })
              .returning();
            if (row === undefined) return yield* Effect.fail(new Error("no row written"));
            // A revocation of every grant at the current watermark would clear this policy's new
            // grants too: the proxy keeps `revokeAll` for as long as its watermark stays. So the
            // policy moves past it, to the next watermark; every host and secret revoked by name
            // (`all` stored each grant it found by name) stays revoked there.
            const [allAtWatermark] = yield* db
              .select({ id: workspaceEgressRevocations.id })
              .from(workspaceEgressRevocations)
              .where(
                and(
                  eq(workspaceEgressRevocations.workspaceId, input.workspaceId),
                  eq(workspaceEgressRevocations.revocationWatermark, row.revocationWatermark),
                  eq(workspaceEgressRevocations.kind, "all"),
                ),
              )
              .limit(1);
            if (allAtWatermark === undefined) return row;
            const [advanced] = yield* db
              .update(workspaceEgressPolicies)
              .set({
                revocationWatermark: sql`${workspaceEgressPolicies.revocationWatermark} + 1`,
              })
              .where(eq(workspaceEgressPolicies.workspaceId, input.workspaceId))
              .returning();
            return advanced ?? row;
          }),
        ),
      ),
    revoke: (input) =>
      withRepoError(
        "revoke",
        db.transaction(() =>
          Effect.gen(function* () {
            // The row is the watermark's lock: two revocations of one workspace take turns.
            yield* db
              .insert(workspaceEgressPolicies)
              .values({ workspaceId: input.workspaceId })
              .onConflictDoNothing();
            const [bumped] = yield* db
              .update(workspaceEgressPolicies)
              .set({
                revocationWatermark: sql`${workspaceEgressPolicies.revocationWatermark} + 1`,
                updatedAt: new Date(),
              })
              .where(eq(workspaceEgressPolicies.workspaceId, input.workspaceId))
              .returning({ revocationWatermark: workspaceEgressPolicies.revocationWatermark });
            if (bumped === undefined) return yield* Effect.fail(new Error("no policy row"));
            const watermark = bumped.revocationWatermark;
            const rows = [...new Set(input.secretIds.map((id) => id.trim()))].map((target) => ({
              kind: "secret" as const,
              target,
            }));
            const hosts = [
              ...new Set(input.hosts.map((host) => canonicalRevocationHost(host) ?? host)),
            ].map((target) => ({ kind: "host" as const, target }));
            const all = input.all ? [{ kind: "all" as const, target: null }] : [];
            yield* db.insert(workspaceEgressRevocations).values(
              [...rows, ...hosts, ...all].map((row) => ({
                workspaceId: input.workspaceId,
                revocationWatermark: watermark,
                kind: row.kind,
                target: row.target,
              })),
            );
            const revocations = yield* db
              .select()
              .from(workspaceEgressRevocations)
              .where(eq(workspaceEgressRevocations.workspaceId, input.workspaceId));
            return tombstonesOf(watermark, revocations);
          }),
        ),
      ),
    tombstones: (workspaceId) =>
      Effect.gen(function* () {
        const policy = yield* getPolicy(workspaceId);
        const revocations = yield* listRevocations(workspaceId);
        return tombstonesOf(policy?.revocationWatermark ?? 0, revocations);
      }),
    ensureProxy: (input) =>
      withRepoError(
        "ensureProxy",
        Effect.gen(function* () {
          const inserted = yield* db
            .insert(workspaceEgressProxies)
            .values(input)
            .onConflictDoNothing()
            .returning();
          const [created] = inserted;
          if (created !== undefined) return { proxy: created, created: true };
          const [existing] = yield* db
            .select()
            .from(workspaceEgressProxies)
            .where(eq(workspaceEgressProxies.runId, input.runId));
          if (existing === undefined) return yield* Effect.fail(new Error("no proxy row"));
          return { proxy: existing, created: false };
        }),
      ),
    recordProxyNetwork: (runId, network) =>
      withRepoError(
        "recordProxyNetwork",
        db
          .update(workspaceEgressProxies)
          .set({ network, updatedAt: new Date() })
          .where(eq(workspaceEgressProxies.runId, runId))
          .pipe(Effect.asVoid),
      ),
    getProxy: (runId) =>
      withRepoError(
        "getProxy",
        db
          .select()
          .from(workspaceEgressProxies)
          .where(eq(workspaceEgressProxies.runId, runId))
          .pipe(Effect.map(([row]) => row)),
      ),
    confirmProxy: (input) =>
      withRepoError(
        "confirmProxy",
        db
          .update(workspaceEgressProxies)
          .set({
            ...(input.policyHash === undefined ? {} : { confirmedPolicyHash: input.policyHash }),
            ...(input.policyRevision === undefined
              ? {}
              : {
                  confirmedPolicyRevision: sql`greatest(coalesce(${workspaceEgressProxies.confirmedPolicyRevision}, -1), ${input.policyRevision})`,
                }),
            confirmedRevocationWatermark: input.revocationWatermark,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(workspaceEgressProxies.runId, input.runId),
              or(
                isNull(workspaceEgressProxies.confirmedRevocationWatermark),
                lte(workspaceEgressProxies.confirmedRevocationWatermark, input.revocationWatermark),
              ),
            ),
          )
          .pipe(Effect.asVoid),
      ),
    listLiveProxies: () =>
      withRepoError(
        "listLiveProxies",
        db
          .select({ proxy: workspaceEgressProxies, policy: workspaceEgressPolicies })
          .from(workspaceEgressProxies)
          .innerJoin(workspaces, eq(workspaces.latestRunId, workspaceEgressProxies.runId))
          .innerJoin(
            workspaceRuntimeInstances,
            eq(workspaceRuntimeInstances.runId, workspaceEgressProxies.runId),
          )
          .leftJoin(
            workspaceEgressPolicies,
            eq(workspaceEgressPolicies.workspaceId, workspaceEgressProxies.workspaceId),
          )
          .where(
            and(
              inArray(workspaceRuntimeInstances.status, [...LIVE_STATUSES]),
              // A stop under way owns the proxy from here: no sweep starts it again behind it.
              isNull(workspaceRuntimeInstances.stopReason),
            ),
          )
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ proxy: row.proxy, policy: row.policy ?? undefined })),
            ),
          ),
      ),
  });
});

export const layer: Layer.Layer<WorkspaceEgressRepo, never, SealantDB> = Layer.effect(
  WorkspaceEgressRepo,
  make,
);
