/**
 * The egress store against a REAL Postgres: revocations take the workspace's next watermark one
 * at a time and their tombstones accumulate; a run's proxy keeps the CA its first launch wrote; a
 * confirmation never moves backwards; and only the current run's live proxy is swept. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable, migrated database; rows go under fresh ids).
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/worker/workspace-egress.db.test.ts
 */
import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import {
  SealantDB,
  user,
  workspaceAttempts,
  WorkspaceEgressRepo,
  WorkspaceRuntimeInstanceRepo,
  workspaces,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
  WorkspaceEgressRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const proxyInput = (runId: string, workspaceId: string, caCertPem: string) => ({
  runId,
  workspaceId,
  proxyContainer: `sealant-${runId}-proxy`,
  adminSocketPath: `/run/sealant/sockets/sealant-${runId}-proxy/proxy-admin.sock`,
  caCertPem,
  caKeySealed: "v1.k1.sealed",
  encryptionKeyId: "k1",
  caNotAfter: new Date(Date.now() + 86_400_000),
});
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | WorkspaceEgressRepo
    | WorkspaceRuntimeInstanceRepo
    | WorkspaceRuntimeLaunchRepo
    | WorkspaceRuntimeRemainsRepo
  >,
) =>
  effect.pipe(
    Effect.provide(
      Layer.mergeAll(
        WorkspaceEgressRepoLayer.layer,
        WorkspaceRuntimeInstanceRepoLayer.layer,
        WorkspaceRuntimeLaunchRepoLayer.layer,
        WorkspaceRuntimeRemainsRepoLayer.layer,
      ),
    ),
  );

describe.skipIf(DATABASE_URL === undefined)("the workspace egress store (Postgres)", () => {
  const userId = `user_egress_${randomUUID()}`;
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      const db = yield* SealantDB;
      yield* db
        .insert(user)
        .values({ id: userId, name: "egress", email: `${userId}@example.test` });
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    const workspaceWithRun = (
      status: "ready" | "stopped" = "ready",
      options: { readonly restartedSince?: boolean } = {},
    ) =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const workspaceId = `ws_egress_${randomUUID()}`;
        const runId = `run_egress_${randomUUID()}`;
        const latestRunId = options.restartedSince === true ? `run_egress_${randomUUID()}` : runId;
        for (const id of new Set([runId, latestRunId])) {
          yield* db.insert(workspaceAttempts).values({ id, ownerUserId: userId });
        }
        yield* db.insert(workspaces).values({ id: workspaceId, ownerUserId: userId, latestRunId });
        yield* run(
          Effect.gen(function* () {
            yield* (yield* WorkspaceRuntimeInstanceRepo).upsertRuntimeInstance({
              runId,
              status,
              adapter: "docker",
              resourceId: `container-${runId}`,
              launchCredentialInjections: [],
            });
          }),
        );
        return { workspaceId, runId };
      });

    it.effect(
      "gives each revocation the next watermark and keeps every tombstone, even with no policy stored",
      () =>
        Effect.gen(function* () {
          const { workspaceId } = yield* workspaceWithRun();
          const tombstones = yield* run(
            Effect.gen(function* () {
              const repo = yield* WorkspaceEgressRepo;
              const [first, second] = yield* Effect.all(
                [
                  repo.revoke({ workspaceId, secretIds: ["psec_a"], hosts: [], all: false }),
                  repo.revoke({
                    workspaceId,
                    secretIds: [],
                    hosts: ["API.example.com"],
                    all: false,
                  }),
                ],
                // Concurrent on purpose: the watermark row serialises them.
                { concurrency: "unbounded" },
              );
              const third = yield* repo.revoke({
                workspaceId,
                secretIds: ["psec_a"],
                hosts: [],
                all: true,
              });
              return { first, second, third };
            }),
          );
          expect(
            [tombstones.first.revocationWatermark, tombstones.second.revocationWatermark].toSorted(
              (left, right) => left - right,
            ),
          ).toEqual([1, 2]);
          expect(tombstones.third).toEqual({
            revocationWatermark: 3,
            revokedSecretIds: ["psec_a"],
            revokedHosts: ["api.example.com"],
            revokedAll: true,
          });
        }),
    );

    it.effect("keeps a policy's revocations when the policy is replaced", () =>
      Effect.gen(function* () {
        const { workspaceId } = yield* workspaceWithRun();
        const after = yield* run(
          Effect.gen(function* () {
            const repo = yield* WorkspaceEgressRepo;
            yield* repo.putPolicy({
              workspaceId,
              networkPolicy: { mode: "standard", policyHash: "h1" },
              brokeredSecrets: [],
              brokeredValuesSealed: undefined,
              encryptionKeyId: undefined,
            });
            yield* repo.revoke({ workspaceId, secretIds: ["psec_b"], hosts: [], all: false });
            yield* repo.putPolicy({
              workspaceId,
              networkPolicy: { mode: "restricted", policyHash: "h2" },
              brokeredSecrets: [],
              brokeredValuesSealed: undefined,
              encryptionKeyId: undefined,
            });
            return {
              policy: yield* repo.getPolicy(workspaceId),
              tombstones: yield* repo.tombstones(workspaceId),
            };
          }),
        );
        expect(after.policy?.networkPolicy?.policyHash).toBe("h2");
        expect(after.tombstones).toMatchObject({
          revocationWatermark: 1,
          revokedSecretIds: ["psec_b"],
        });
      }),
    );

    it.effect(
      "keeps the CA a run's first launch wrote, and never moves a confirmation backwards",
      () =>
        Effect.gen(function* () {
          const { workspaceId, runId } = yield* workspaceWithRun();
          const result = yield* run(
            Effect.gen(function* () {
              const repo = yield* WorkspaceEgressRepo;
              const first = yield* repo.ensureProxy(proxyInput(runId, workspaceId, "CA-1"));
              const again = yield* repo.ensureProxy(proxyInput(runId, workspaceId, "CA-2"));
              yield* repo.confirmProxy({ runId, policyHash: "h", revocationWatermark: 5 });
              yield* repo.confirmProxy({ runId, policyHash: "old", revocationWatermark: 4 });
              return { first, again, stored: yield* repo.getProxy(runId) };
            }),
          );
          expect(result.first.created).toBe(true);
          expect(result.again).toMatchObject({ created: false, proxy: { caCertPem: "CA-1" } });
          expect(result.stored).toMatchObject({
            confirmedPolicyHash: "h",
            confirmedRevocationWatermark: 5,
          });
        }),
    );

    it.effect("sweeps only the current run's proxy, and only while its executor may run", () =>
      Effect.gen(function* () {
        const live = yield* workspaceWithRun("ready");
        const stopped = yield* workspaceWithRun("stopped");
        // A restart moved this workspace on to a newer run: its old run's proxy is not the current one.
        const replaced = yield* workspaceWithRun("ready", { restartedSince: true });
        const listed = yield* run(
          Effect.gen(function* () {
            const repo = yield* WorkspaceEgressRepo;
            for (const each of [live, stopped, replaced]) {
              yield* repo.ensureProxy(proxyInput(each.runId, each.workspaceId, "CA"));
            }
            return yield* repo.listLiveProxies();
          }),
        );
        const runs = listed.map((row) => row.proxy.runId);
        expect(runs).toContain(live.runId);
        expect(runs).not.toContain(stopped.runId);
        expect(runs).not.toContain(replaced.runId);
      }),
    );

    it.effect(
      "leaves a proxy to the stop under way: no sweep sees it once its stop is requested",
      () =>
        Effect.gen(function* () {
          const { workspaceId, runId } = yield* workspaceWithRun("ready");
          const before = yield* run(
            Effect.gen(function* () {
              const repo = yield* WorkspaceEgressRepo;
              yield* repo.ensureProxy(proxyInput(runId, workspaceId, "CA"));
              return yield* repo.listLiveProxies();
            }),
          );
          const after = yield* run(
            Effect.gen(function* () {
              yield* (yield* WorkspaceRuntimeInstanceRepo).markStopRequested({
                runId,
                stopReason: "user",
              });
              return yield* (yield* WorkspaceEgressRepo).listLiveProxies();
            }),
          );
          expect(before.map((row) => row.proxy.runId)).toContain(runId);
          expect(after.map((row) => row.proxy.runId)).not.toContain(runId);
        }),
    );

    it.effect(
      "bumps the policy revision on every write, a value-only rotation included, and confirms it forward only",
      () =>
        Effect.gen(function* () {
          const { workspaceId, runId } = yield* workspaceWithRun();
          const put = {
            workspaceId,
            networkPolicy: { mode: "standard" as const, policyHash: "h" },
            brokeredSecrets: [],
            encryptionKeyId: "k1",
          };
          const result = yield* run(
            Effect.gen(function* () {
              const repo = yield* WorkspaceEgressRepo;
              const first = yield* repo.putPolicy({ ...put, brokeredValuesSealed: "v1.k1.a" });
              const rotated = yield* repo.putPolicy({ ...put, brokeredValuesSealed: "v1.k1.b" });
              yield* repo.ensureProxy(proxyInput(runId, workspaceId, "CA"));
              yield* repo.confirmProxy({
                runId,
                policyHash: "h",
                revocationWatermark: 0,
                policyRevision: rotated.policyRevision,
              });
              yield* repo.confirmProxy({
                runId,
                policyHash: "h",
                revocationWatermark: 0,
                policyRevision: first.policyRevision,
              });
              return { first, rotated, proxy: yield* repo.getProxy(runId) };
            }),
          );
          // A first write is revision 1, above the 0 a run with no stored policy confirms.
          expect(result.first.policyRevision).toBe(1);
          expect(result.rotated.policyRevision).toBe(2);
          expect(result.proxy?.confirmedPolicyRevision).toBe(result.rotated.policyRevision);
        }),
    );

    it.effect(
      "moves a policy applied after a revocation of everything past it, keeping what was revoked by name",
      () =>
        Effect.gen(function* () {
          const { workspaceId } = yield* workspaceWithRun();
          const result = yield* run(
            Effect.gen(function* () {
              const repo = yield* WorkspaceEgressRepo;
              yield* repo.putPolicy({
                workspaceId,
                networkPolicy: {
                  mode: "restricted",
                  policyHash: "h1",
                  allowHosts: [{ host: "old.example.com" }],
                },
                brokeredSecrets: [],
                brokeredValuesSealed: undefined,
                encryptionKeyId: undefined,
              });
              const revoked = yield* repo.revoke({
                workspaceId,
                secretIds: [],
                hosts: ["old.example.com"],
                all: true,
              });
              const applied = yield* repo.putPolicy({
                workspaceId,
                networkPolicy: {
                  mode: "restricted",
                  policyHash: "h2",
                  allowHosts: [{ host: "new.example.com" }],
                },
                brokeredSecrets: [],
                brokeredValuesSealed: undefined,
                encryptionKeyId: undefined,
              });
              const again = yield* repo.putPolicy({
                workspaceId,
                networkPolicy: { mode: "restricted", policyHash: "h3" },
                brokeredSecrets: [],
                brokeredValuesSealed: undefined,
                encryptionKeyId: undefined,
              });
              return { revoked, applied, again, tombstones: yield* repo.tombstones(workspaceId) };
            }),
          );
          expect(result.applied.revocationWatermark).toBe(result.revoked.revocationWatermark + 1);
          // Past the revocation of everything once: a later write leaves the watermark where it is.
          expect(result.again.revocationWatermark).toBe(result.applied.revocationWatermark);
          expect(result.tombstones.revokedHosts).toEqual(["old.example.com"]);
        }),
    );
  });
});
