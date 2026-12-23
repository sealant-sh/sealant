/**
 * Real Postgres integration tests for `ComputeNodesRepo`: atomic single-use pairing exchange
 * (including concurrent races), token hash lookup, capability/status transitions, owner scoping,
 * owner-wide revocation invalidating pending pairings, and `ControlPlaneEventBus` NOTIFY triggers.
 * Gated on `SEALANT_TEST_DATABASE_URL`.
 */
import { randomUUID } from "node:crypto";

import * as PgClient from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { newWorkspaceSchema } from "@sealant/validators";
import { eq, inArray } from "drizzle-orm";
import { Cause, Effect, Exit, Layer, Queue, Redacted, Schema, Stream } from "effect";

import * as SealantDBLayer from "../../client/layer.js";
import { SealantDB } from "../../client/service.js";
import * as ControlPlaneEventBusLayer from "../../control-plane-events/layer.js";
import {
  ControlPlaneEventBus,
  type ControlPlaneBusEvent,
} from "../../control-plane-events/service.js";
import { user } from "../../schema/auth.js";
import { workspaceAttempts } from "../../schema/control-plane.js";
import { ociImageBuildJobs, workspaceRuntimeInstances } from "../../schema/workspace-build-jobs.js";
import { ownPgClient } from "../../testing/own-pg-client.js";
import * as ComputeNodesRepoLayer from "./layer.js";
import { ComputeNodesRepo } from "./service.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const TestLayer = ComputeNodesRepoLayer.layer.pipe(
  Layer.provideMerge(SealantDBLayer.layer),
  Layer.provide(PgClient.layer({ url: Redacted.make(DATABASE_URL ?? "") })),
);

const seedOwner = Effect.gen(function* () {
  const db = yield* SealantDB;
  const id = randomUUID();
  const owner = `user_${id}`;
  yield* Effect.addFinalizer(() =>
    Effect.orDie(db.delete(user).where(eq(user.id, owner))).pipe(Effect.ignore),
  );
  yield* db
    .insert(user)
    .values({ id: owner, name: "compute-nodes", email: `${owner}@example.test` });
  return owner;
});

describe.skipIf(DATABASE_URL === undefined)("ComputeNodesRepo (Postgres)", () => {
  it.live("enforces single-use pairing atomically under concurrent exchange races", () =>
    Effect.gen(function* () {
      const repo = yield* ComputeNodesRepo;
      const owner = yield* seedOwner;
      const now = new Date();
      const codeHash = `hash_${randomUUID()}`;

      yield* repo.createPairing({
        id: `pair_${randomUUID()}`,
        ownerUserId: owner,
        organizationId: "org_1",
        name: "workstation",
        codeHash,
        expiresAt: new Date(now.getTime() + 60_000),
      });

      const [first, second] = yield* Effect.all(
        [
          repo.consumePairingAndCreateNode({
            codeHash,
            nodeId: `node_${randomUUID()}`,
            tokenId: `tok_${randomUUID()}`,
            tokenHash: `th_${randomUUID()}`,
            now,
          }),
          repo.consumePairingAndCreateNode({
            codeHash,
            nodeId: `node_${randomUUID()}`,
            tokenId: `tok_${randomUUID()}`,
            tokenHash: `th_${randomUUID()}`,
            now,
          }),
        ],
        { concurrency: "unbounded" },
      );

      const outcomes = [first.outcome, second.outcome].toSorted();
      expect(outcomes).toEqual(["already-used", "consumed"]);

      const winner = first.outcome === "consumed" ? first : second;
      if (winner.outcome !== "consumed") throw new Error("Expected one consumed pairing");

      const active = yield* repo.getActiveTokenByHash({
        tokenHash: winner.token.tokenHash,
        now,
      });
      expect(active?.node.id).toBe(winner.node.id);
      expect(active?.node.ownerUserId).toBe(owner);
      expect(active?.node.status).toBe("offline");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("enforces owner scoping, connection-fenced offline, and fail-closed revocation", () =>
    Effect.gen(function* () {
      const repo = yield* ComputeNodesRepo;
      const alice = yield* seedOwner;
      const bob = yield* seedOwner;
      const now = new Date();
      const codeHash = `hash_${randomUUID()}`;
      const tokenHash = `th_${randomUUID()}`;
      const nodeId = `node_${randomUUID()}`;

      yield* repo.createPairing({
        id: `pair_${randomUUID()}`,
        ownerUserId: alice,
        name: "alice-pc",
        codeHash,
        expiresAt: new Date(now.getTime() + 60_000),
      });

      const consumed = yield* repo.consumePairingAndCreateNode({
        codeHash,
        nodeId,
        tokenId: `tok_${randomUUID()}`,
        tokenHash,
        now,
      });
      expect(consumed.outcome).toBe("consumed");

      // Bob cannot read or revoke Alice's node.
      expect(yield* repo.getNodeForOwner({ nodeId, ownerUserId: bob })).toBeUndefined();
      expect(yield* repo.revokeNodeForOwner({ nodeId, ownerUserId: bob, at: now })).toBeNull();

      // Online + capabilities update works while active, recording connectionId.
      const connId = `conn_${randomUUID()}`;
      const online = yield* repo.markNodeOnline({
        nodeId,
        seenAt: now,
        connectionId: connId,
        capabilities: {
          runtimes: ["docker", "host-vm"],
          os: "linux",
          arch: "x86_64",
          cpuCount: 16,
          memoryBytes: 64 * 1024 ** 3,
          diskFreeBytes: 500 * 1024 ** 3,
          cachedImageDigests: ["sha256:abc"],
          nodeAgentVersion: "0.1.0",
        },
      });
      expect(online?.status).toBe("online");
      expect(online?.activeConnectionId).toBe(connId);
      expect(online?.capabilitiesJson?.runtimes).toEqual(["docker", "host-vm"]);

      // A stale connection id cannot mark the newer connection offline.
      expect(
        yield* repo.markNodeOffline({
          nodeId,
          at: now,
          expectedConnectionId: "stale-connection-id",
        }),
      ).toBeNull();
      expect((yield* repo.getNodeById(nodeId))?.status).toBe("online");

      // Matching connection id transitions cleanly to offline.
      const offline = yield* repo.markNodeOffline({
        nodeId,
        at: now,
        expectedConnectionId: connId,
      });
      expect(offline?.status).toBe("offline");
      expect(offline?.activeConnectionId).toBeNull();

      // Revoking marks the node revoked, invalidates its token, and blocks re-online.
      const revoked = yield* repo.revokeNodeForOwner({ nodeId, ownerUserId: alice, at: now });
      expect(revoked?.status).toBe("revoked");
      expect(revoked?.revokedAt).not.toBeNull();
      expect(yield* repo.getActiveTokenByHash({ tokenHash, now })).toBeUndefined();
      expect(yield* repo.markNodeOnline({ nodeId, seenAt: now, connectionId: "late" })).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("invalidates outstanding unconsumed pairings during owner-wide revocation", () =>
    Effect.gen(function* () {
      const repo = yield* ComputeNodesRepo;
      const owner = yield* seedOwner;
      const now = new Date();
      const pendingHash = `hash_pending_${randomUUID()}`;
      const activeHash = `hash_active_${randomUUID()}`;
      const nodeId = `node_${randomUUID()}`;
      const tokenHash = `th_${randomUUID()}`;

      yield* repo.createPairing({
        id: `pair_${randomUUID()}`,
        ownerUserId: owner,
        name: "existing-pc",
        codeHash: activeHash,
        expiresAt: new Date(now.getTime() + 60_000),
      });
      const consumed = yield* repo.consumePairingAndCreateNode({
        codeHash: activeHash,
        nodeId,
        tokenId: `tok_${randomUUID()}`,
        tokenHash,
        now,
      });
      expect(consumed.outcome).toBe("consumed");

      // Mint a second pairing code that has not been exchanged yet.
      yield* repo.createPairing({
        id: `pair_${randomUUID()}`,
        ownerUserId: owner,
        name: "pending-laptop",
        codeHash: pendingHash,
        expiresAt: new Date(now.getTime() + 60_000),
      });

      // Owner-wide revocation revokes existing nodes, tokens, AND unconsumed pairings atomically.
      const revokedIds = yield* repo.revokeAllNodesForOwner({ ownerUserId: owner, at: now });
      expect(revokedIds).toEqual([nodeId]);
      expect(yield* repo.getActiveTokenByHash({ tokenHash, now })).toBeUndefined();

      const lateExchange = yield* repo.consumePairingAndCreateNode({
        codeHash: pendingHash,
        nodeId: `node_${randomUUID()}`,
        tokenId: `tok_${randomUUID()}`,
        tokenHash: `th_${randomUUID()}`,
        now,
      });
      expect(lateExchange.outcome).toBe("revoked");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live(
    "never leaves valid credentials when consumePairingAndCreateNode races revokeAllNodesForOwner",
    () =>
      Effect.gen(function* () {
        const repo = yield* ComputeNodesRepo;
        const owner = yield* seedOwner;
        const now = new Date();

        // Run multiple concurrent pairing-exchange vs owner-revocation races against real Postgres.
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const codeHash = `hash_race_${attempt}_${randomUUID()}`;
          const nodeId = `node_race_${attempt}_${randomUUID()}`;
          const tokenHash = `th_race_${attempt}_${randomUUID()}`;

          yield* repo.createPairing({
            id: `pair_race_${attempt}_${randomUUID()}`,
            ownerUserId: owner,
            name: `race-pc-${attempt}`,
            codeHash,
            expiresAt: new Date(now.getTime() + 60_000),
          });

          const [exchanged] = yield* Effect.all(
            [
              repo.consumePairingAndCreateNode({
                codeHash,
                nodeId,
                tokenId: `tok_race_${attempt}_${randomUUID()}`,
                tokenHash,
                now,
              }),
              repo.revokeAllNodesForOwner({ ownerUserId: owner, at: now }),
            ],
            { concurrency: "unbounded" },
          );

          // Regardless of commit ordering, NO active token may survive after both transactions commit.
          expect(yield* repo.getActiveTokenByHash({ tokenHash, now })).toBeUndefined();
          if (exchanged.outcome === "consumed") {
            const node = yield* repo.getNodeById(nodeId);
            expect(node?.status).toBe("revoked");
            expect(node?.revokedAt).not.toBeNull();
          } else {
            expect(exchanged.outcome).toBe("revoked");
          }
        }
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("refuses expired pairing codes without creating a node", () =>
    Effect.gen(function* () {
      const repo = yield* ComputeNodesRepo;
      const owner = yield* seedOwner;
      const now = new Date();
      const codeHash = `hash_${randomUUID()}`;

      yield* repo.createPairing({
        id: `pair_${randomUUID()}`,
        ownerUserId: owner,
        name: "expired-pc",
        codeHash,
        expiresAt: new Date(now.getTime() - 1_000),
      });

      const result = yield* repo.consumePairingAndCreateNode({
        codeHash,
        nodeId: `node_${randomUUID()}`,
        tokenId: `tok_${randomUUID()}`,
        tokenHash: `th_${randomUUID()}`,
        now,
      });
      expect(result.outcome).toBe("expired");
      expect(yield* repo.listNodesForOwner(owner)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live(
    "emits compute_node.connected and compute_node.revoked over Postgres NOTIFY",
    () => {
      const { layer: PgLayer, awaitListening } = ownPgClient(DATABASE_URL ?? "");
      const BusTestLayer = Layer.mergeAll(
        ComputeNodesRepoLayer.layer.pipe(Layer.provideMerge(SealantDBLayer.layer)),
        ControlPlaneEventBusLayer.layer,
      ).pipe(Layer.provideMerge(PgLayer));

      return Effect.gen(function* () {
        const repo = yield* ComputeNodesRepo;
        const bus = yield* ControlPlaneEventBus;
        const owner = yield* seedOwner;
        const now = new Date();
        const nodeId = `node_${randomUUID()}`;
        const codeHash = `hash_${randomUUID()}`;

        const received = yield* Queue.unbounded<ControlPlaneBusEvent>();
        yield* Stream.unwrap(bus.subscribe).pipe(
          Stream.filter((event) => event.type === "resync" || event.ownerUserId === owner),
          Stream.runForEach((event) => Queue.offer(received, event)),
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logError("compute-nodes test bus subscriber failed", cause),
          ),
          Effect.forkScoped,
        );
        const next = Queue.take(received).pipe(Effect.timeout("10 seconds"));
        const nextChange = Effect.gen(function* () {
          for (;;) {
            const event = yield* next;
            if (event.type !== "resync") return event;
          }
        });

        expect(yield* next).toEqual({ type: "resync", reason: "subscribed" });
        yield* awaitListening;

        yield* repo.createPairing({
          id: `pair_${randomUUID()}`,
          ownerUserId: owner,
          name: "notified-pc",
          codeHash,
          expiresAt: new Date(now.getTime() + 60_000),
        });
        const consumed = yield* repo.consumePairingAndCreateNode({
          codeHash,
          nodeId,
          tokenId: `tok_${randomUUID()}`,
          tokenHash: `th_${randomUUID()}`,
          now,
        });
        expect(consumed.outcome).toBe("consumed");

        const connId = `conn_${randomUUID()}`;
        yield* repo.markNodeOnline({ nodeId, seenAt: now, connectionId: connId });
        expect(yield* nextChange).toEqual({
          type: "compute_node.connected",
          nodeId,
          ownerUserId: owner,
          connectionId: connId,
          updatedAt: expect.any(String),
        });

        yield* repo.revokeNodeForOwner({ nodeId, ownerUserId: owner, at: now });
        expect(yield* nextChange).toEqual({
          type: "compute_node.revoked",
          nodeId,
          ownerUserId: owner,
          updatedAt: expect.any(String),
        });
      }).pipe(Effect.scoped, Effect.provide(BusTestLayer));
    },
    30_000,
  );

  it.live("authorizes only the owner's non-cancelled succeeded build digests", () =>
    Effect.gen(function* () {
      const db = yield* SealantDB;
      const repo = yield* ComputeNodesRepo;
      const alice = yield* seedOwner;
      const bob = yield* seedOwner;

      const aliceDigest = `sha256:${"1".repeat(64)}`;
      const cancelledDigest = `sha256:${"2".repeat(64)}`;
      const failedDigest = `sha256:${"3".repeat(64)}`;
      const unknownDigest = `sha256:${"9".repeat(64)}`;

      const okRunId = `run_ok_${randomUUID()}`;
      const cancelledRunId = `run_cancel_${randomUUID()}`;
      const failedRunId = `run_fail_${randomUUID()}`;

      yield* db.insert(workspaceAttempts).values([
        { id: okRunId, ownerUserId: alice, status: "running", triggerType: "api" },
        { id: cancelledRunId, ownerUserId: alice, status: "cancelled", triggerType: "api" },
        { id: failedRunId, ownerUserId: alice, status: "failed", triggerType: "api" },
      ]);

      const minimalSpec = Schema.decodeUnknownSync(newWorkspaceSchema)({
        version: "1",
        sources: {
          workspace: {
            kind: "git",
            provider: "generic",
            url: "https://example.test/r.git",
          },
        },
        harness: { id: "claude-code" },
        customization: { enableSealantd: true },
        target: {
          os: { family: "ubuntu", mode: "prefer" },
          runtime: { family: "paired-node", mode: "require" },
        },
        lifecycle: {
          startup: {
            foreground: { kind: "command", run: "sleep infinity", shell: "bash" },
          },
        },
      });

      const okJobId = `job_ok_${randomUUID()}`;
      const cancelledJobId = `job_cancel_${randomUUID()}`;
      const failedJobId = `job_fail_${randomUUID()}`;
      const jobIds = [okJobId, cancelledJobId, failedJobId];
      yield* Effect.addFinalizer(() =>
        Effect.orDie(
          db.delete(ociImageBuildJobs).where(inArray(ociImageBuildJobs.id, jobIds)),
        ).pipe(Effect.ignore),
      );

      yield* db.insert(ociImageBuildJobs).values([
        {
          id: okJobId,
          runId: okRunId,
          status: "succeeded",
          registryId: "local",
          repository: "repo",
          tag: "v1",
          requestPayload: minimalSpec,
          publishedReference: "local/repo:v1",
          publishedDigestReference: `local/repo@${aliceDigest}`,
          publishedDigest: aliceDigest,
        },
        {
          id: cancelledJobId,
          runId: cancelledRunId,
          status: "succeeded",
          registryId: "local",
          repository: "repo",
          tag: "v2",
          requestPayload: minimalSpec,
          publishedReference: "local/repo:v2",
          publishedDigestReference: `local/repo@${cancelledDigest}`,
          publishedDigest: cancelledDigest,
        },
        {
          id: failedJobId,
          runId: failedRunId,
          status: "failed",
          registryId: "local",
          repository: "repo",
          tag: "v3",
          requestPayload: minimalSpec,
          publishedDigest: failedDigest,
        },
      ]);

      // Alice's succeeded build digest is authorized for Alice, never for Bob.
      expect(
        yield* repo.isDigestAuthorizedForOwner({ ownerUserId: alice, digest: aliceDigest }),
      ).toBe(true);
      expect(
        yield* repo.isDigestAuthorizedForOwner({ ownerUserId: bob, digest: aliceDigest }),
      ).toBe(false);

      // Cancelled attempt, failed build, and unknown host image digests are refused.
      expect(
        yield* repo.isDigestAuthorizedForOwner({ ownerUserId: alice, digest: cancelledDigest }),
      ).toBe(false);
      expect(
        yield* repo.isDigestAuthorizedForOwner({ ownerUserId: alice, digest: failedDigest }),
      ).toBe(false);
      expect(
        yield* repo.isDigestAuthorizedForOwner({ ownerUserId: alice, digest: unknownDigest }),
      ).toBe(false);

      // Authoritative workspace owner resolution by runId and by runtime resourceId.
      const resourceId = `paired:node_db_${randomUUID()}:ctr_1`;
      yield* db.insert(workspaceRuntimeInstances).values({
        runId: okRunId,
        status: "ready",
        adapter: "paired-node",
        resourceId,
      });
      expect(yield* repo.getWorkspaceOwnerForRuntime({ runId: okRunId })).toBe(alice);
      expect(yield* repo.getWorkspaceOwnerForRuntime({ resourceId })).toBe(alice);
      expect(
        yield* repo.getWorkspaceOwnerForRuntime({
          runId: "run_missing",
          resourceId,
        }),
      ).toBe(alice);
      expect(
        yield* repo.getWorkspaceOwnerForRuntime({
          runId: "run_missing",
          resourceId: "paired:node_missing:ctr_none",
        }),
      ).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live(
    "enforces organization scope visibility, personal isolation, and org-node digest authorization",
    () =>
      Effect.gen(function* () {
        const repo = yield* ComputeNodesRepo;
        const db = yield* SealantDB;
        const alice = yield* seedOwner;
        const bob = yield* seedOwner;
        const now = new Date();
        const orgA = `org_a_${randomUUID()}`;
        const orgB = `org_b_${randomUUID()}`;

        // CHECK constraint rejects scope='organization' without organizationId.
        const badScopeExit = yield* Effect.exit(
          repo.createPairing({
            id: `pair_bad_${randomUUID()}`,
            ownerUserId: alice,
            scope: "organization",
            organizationId: null,
            name: "invalid-org-node",
            codeHash: `hash_bad_${randomUUID()}`,
            expiresAt: new Date(now.getTime() + 60_000),
          }),
        );
        expect(Exit.isFailure(badScopeExit)).toBe(true);

        // Pair one personal node and one organization node for Alice in orgA.
        const personalCode = `hash_personal_${randomUUID()}`;
        yield* repo.createPairing({
          id: `pair_personal_${randomUUID()}`,
          ownerUserId: alice,
          scope: "personal",
          organizationId: orgA,
          name: "alice-personal",
          codeHash: personalCode,
          expiresAt: new Date(now.getTime() + 60_000),
        });
        const personalRes = yield* repo.consumePairingAndCreateNode({
          codeHash: personalCode,
          nodeId: `node_personal_${randomUUID()}`,
          tokenId: `tok_personal_${randomUUID()}`,
          tokenHash: `th_personal_${randomUUID()}`,
          now,
        });
        if (personalRes.outcome !== "consumed") throw new Error("Expected personal node");

        const orgCode = `hash_org_${randomUUID()}`;
        yield* repo.createPairing({
          id: `pair_org_${randomUUID()}`,
          ownerUserId: alice,
          scope: "organization",
          organizationId: orgA,
          name: "team-studio",
          codeHash: orgCode,
          expiresAt: new Date(now.getTime() + 60_000),
        });
        const orgRes = yield* repo.consumePairingAndCreateNode({
          codeHash: orgCode,
          nodeId: `node_org_${randomUUID()}`,
          tokenId: `tok_org_${randomUUID()}`,
          tokenHash: `th_org_${randomUUID()}`,
          now,
        });
        if (orgRes.outcome !== "consumed") throw new Error("Expected org node");
        expect(orgRes.node.scope).toBe("organization");
        expect(personalRes.node.scope).toBe("personal");

        // Bob in orgA sees only the org node (never Alice's personal node).
        const bobInOrgA = yield* repo.listNodesForOwner(bob, {
          organizationId: orgA,
        });
        expect(bobInOrgA.map((n) => n.id)).toEqual([orgRes.node.id]);
        expect(
          yield* repo.getNodeForOwner({
            nodeId: personalRes.node.id,
            ownerUserId: bob,
            organizationId: orgA,
          }),
        ).toBeUndefined();
        expect(
          (yield* repo.getNodeForOwner({
            nodeId: orgRes.node.id,
            ownerUserId: bob,
            organizationId: orgA,
          }))?.id,
        ).toBe(orgRes.node.id);

        // Bob in orgB or without organizationId sees neither.
        expect(yield* repo.listNodesForOwner(bob, { organizationId: orgB })).toEqual([]);
        expect(yield* repo.listNodesForOwner(bob)).toEqual([]);

        // Bob's workspace build targeting Alice's org node authorizes digest pull on that org node only.
        const bobRunId = `run_org_bob_${randomUUID()}`;
        const bobDigest = `sha256:${randomUUID().replaceAll("-", "")}${"b".repeat(32)}`;
        const jobId = `job_org_bob_${randomUUID()}`;
        yield* Effect.addFinalizer(() =>
          Effect.orDie(db.delete(ociImageBuildJobs).where(eq(ociImageBuildJobs.id, jobId))).pipe(
            Effect.ignore,
          ),
        );
        yield* Effect.addFinalizer(() =>
          Effect.orDie(db.delete(workspaceAttempts).where(eq(workspaceAttempts.id, bobRunId))).pipe(
            Effect.ignore,
          ),
        );
        yield* db.insert(workspaceAttempts).values({
          id: bobRunId,
          ownerUserId: bob,
          status: "running",
          triggerType: "api",
        });
        const orgSpec = Schema.decodeUnknownSync(newWorkspaceSchema)({
          version: "1",
          sources: {
            workspace: { kind: "git", provider: "generic", url: "https://example.test/r.git" },
          },
          harness: { id: "claude-code" },
          customization: { enableSealantd: true },
          runtime: { nodeId: orgRes.node.id, nodeOrganizationId: orgA },
          target: {
            os: { family: "ubuntu", mode: "prefer" },
            runtime: { family: "paired-node", mode: "require" },
          },
          lifecycle: {
            startup: {
              foreground: { kind: "command", run: "sleep infinity", shell: "bash" },
            },
          },
        });
        yield* db.insert(ociImageBuildJobs).values({
          id: jobId,
          runId: bobRunId,
          status: "succeeded",
          registryId: "local",
          repository: "repo",
          tag: "org-v1",
          requestPayload: orgSpec,
          publishedReference: "local/repo:org-v1",
          publishedDigestReference: `local/repo@${bobDigest}`,
          publishedDigest: bobDigest,
        });

        // Authorized when called for the matching org-scoped node.
        expect(
          yield* repo.isDigestAuthorizedForOwner({
            ownerUserId: alice,
            digest: bobDigest,
            nodeId: orgRes.node.id,
            scope: "organization",
            organizationId: orgA,
          }),
        ).toBe(true);
        // Denied for a personal node or wrong organization.
        expect(
          yield* repo.isDigestAuthorizedForOwner({
            ownerUserId: alice,
            digest: bobDigest,
            nodeId: orgRes.node.id,
            scope: "personal",
            organizationId: orgA,
          }),
        ).toBe(false);
        expect(
          yield* repo.isDigestAuthorizedForOwner({
            ownerUserId: alice,
            digest: bobDigest,
            nodeId: orgRes.node.id,
            scope: "organization",
            organizationId: orgB,
          }),
        ).toBe(false);

        // Org revoke succeeds for Bob in orgA; personal revoke fails for Bob.
        expect(
          yield* repo.revokeNodeForOwner({
            nodeId: personalRes.node.id,
            ownerUserId: bob,
            organizationId: orgA,
            at: now,
          }),
        ).toBeNull();
        const revoked = yield* repo.revokeNodeForOwner({
          nodeId: orgRes.node.id,
          ownerUserId: bob,
          organizationId: orgA,
          at: now,
        });
        expect(revoked?.status).toBe("revoked");
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
