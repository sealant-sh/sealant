/**
 * Real Postgres integration tests for `ComputeNodeTunnelsRepo`:
 * - durable `preparing` -> `active` -> `teardown_pending` -> `closed` transitions
 * - idempotent `stagePendingRotation` & atomic `commitPendingRotation`
 * - partial unique live `(node_id, stream_id)` constraint
 * - `markNodeRevoked` closing all live/pending tunnels for a revoked node
 * Gated on `SEALANT_TEST_DATABASE_URL`.
 */
import { randomUUID } from "node:crypto";

import * as PgClient from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect, Layer, Redacted, Result } from "effect";

import * as SealantDBLayer from "../../client/layer.js";
import { SealantDB } from "../../client/service.js";
import { user } from "../../schema/auth.js";
import * as ComputeNodesRepoLayer from "../compute-nodes/layer.js";
import { ComputeNodesRepo } from "../compute-nodes/service.js";
import * as ComputeNodeTunnelsRepoLayer from "./layer.js";
import { ComputeNodeTunnelsRepo } from "./service.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const TestLayer = Layer.merge(ComputeNodesRepoLayer.layer, ComputeNodeTunnelsRepoLayer.layer).pipe(
  Layer.provideMerge(SealantDBLayer.layer),
  Layer.provide(PgClient.layer({ url: Redacted.make(DATABASE_URL ?? "") })),
);

const seedOwnerAndNode = Effect.gen(function* () {
  const db = yield* SealantDB;
  const nodesRepo = yield* ComputeNodesRepo;
  const id = randomUUID();
  const owner = `user_${id}`;
  yield* Effect.addFinalizer(() =>
    Effect.orDie(db.delete(user).where(eq(user.id, owner))).pipe(Effect.ignore),
  );
  yield* db
    .insert(user)
    .values({ id: owner, name: "node-tunnel-owner", email: `${owner}@example.test` });
  const now = new Date();
  const codeHash = `hash_${randomUUID()}`;
  yield* nodesRepo.createPairing({
    id: `pair_${randomUUID()}`,
    ownerUserId: owner,
    organizationId: null,
    name: "workstation",
    codeHash,
    expiresAt: new Date(now.getTime() + 60_000),
  });
  const consumed = yield* nodesRepo.consumePairingAndCreateNode({
    codeHash,
    nodeId: `node_${randomUUID()}`,
    tokenId: `tok_${randomUUID()}`,
    tokenHash: `tokhash_${randomUUID()}`,
    now,
  });
  if (consumed.outcome !== "consumed") {
    throw new Error(`expected consumed pairing, got ${consumed.outcome}`);
  }
  return { owner, nodeId: consumed.node.id };
});

describe.skipIf(DATABASE_URL === undefined)("ComputeNodeTunnelsRepo (Postgres)", () => {
  it.live(
    "persists lifecycle transitions, idempotent rotation staging, stream uniqueness, and node revocation",
    () =>
      Effect.gen(function* () {
        const repo = yield* ComputeNodeTunnelsRepo;
        const { owner, nodeId } = yield* seedOwnerAndNode;
        const now = new Date();
        const runId = `run_${randomUUID()}`;
        const workspaceId = `ws_${randomUUID()}`;

        const preparing = yield* repo.createPreparing({
          runId,
          workspaceId,
          nodeId,
          ownerUserId: owner,
          reservationId: randomUUID(),
          streamId: 42,
          keyGeneration: 1,
          reachSubnet: "172.16.4.32/27",
          aliases: ["postgres"],
          gatewayHostId: "gw-host-a",
          gatewayHost: "127.0.0.1",
          gatewayPublicKey: "A".repeat(43) + "=",
          clientPublicKey: "B".repeat(43) + "=",
          sealedKeys: "sealed-gen-1",
          prepareLeaseUntil: new Date(now.getTime() + 60_000),
          now,
        });
        expect(preparing.state).toBe("preparing");
        expect(preparing.workspaceId).toBe(workspaceId);
        expect(preparing.gatewayHostId).toBe("gw-host-a");
        expect(preparing.gatewayPort).toBeGreaterThanOrEqual(61_512);
        expect(preparing.gatewayPort).toBeLessThanOrEqual(61_999);
        expect((yield* repo.listAllPreparing()).some((row) => row.runId === runId)).toBe(true);

        // Lease-protected preparing row MUST NOT be claimed before its lease expires!
        expect(
          yield* repo.claimAbandonedPreparing({
            runId,
            expectedReservationId: preparing.reservationId,
            now,
          }),
        ).toBeNull();

        // A second concurrent prepare on the SAME gateway host allocates a DISTINCT collision-free port!
        const runIdOther = `run_${randomUUID()}`;
        const preparing2 = yield* repo.createPreparing({
          runId: runIdOther,
          workspaceId,
          nodeId,
          ownerUserId: owner,
          reservationId: randomUUID(),
          streamId: 43,
          keyGeneration: 1,
          reachSubnet: "172.16.5.32/27",
          aliases: ["redis"],
          gatewayHostId: "gw-host-a",
          gatewayHost: "127.0.0.1",
          gatewayPublicKey: "K".repeat(43) + "=",
          clientPublicKey: "L".repeat(43) + "=",
          sealedKeys: "sealed-gen-other",
          prepareLeaseUntil: new Date(now.getTime() - 1_000),
          now,
        });
        expect(preparing2.gatewayPort).not.toBe(preparing.gatewayPort);

        // Explicit duplicate `(gatewayHostId, gatewayPort)` while live is rejected by partial unique index.
        const dupPort = yield* Effect.result(
          repo.createPreparing({
            runId: `run_${randomUUID()}`,
            workspaceId,
            nodeId,
            ownerUserId: owner,
            reservationId: randomUUID(),
            streamId: 44,
            keyGeneration: 1,
            reachSubnet: "172.16.6.32/27",
            aliases: ["api"],
            gatewayHostId: "gw-host-a",
            gatewayHost: "127.0.0.1",
            gatewayPort: preparing.gatewayPort,
            gatewayPublicKey: "M".repeat(43) + "=",
            clientPublicKey: "N".repeat(43) + "=",
            sealedKeys: "sealed-dup-port",
            now,
          }),
        );
        expect(Result.isFailure(dupPort)).toBe(true);

        // Expired preparing row IS claimed only when reservationId matches!
        expect(
          yield* repo.claimAbandonedPreparing({
            runId: runIdOther,
            expectedReservationId: "wrong-reservation",
            now,
          }),
        ).toBeNull();
        const claimedExpired = yield* repo.claimAbandonedPreparing({
          runId: runIdOther,
          expectedReservationId: preparing2.reservationId,
          now,
        });
        expect(claimedExpired?.state).toBe("teardown_pending");
        yield* repo.markGatewayRemoved({ runId: runIdOther, now });
        yield* repo.markPeerTornDown({ runId: runIdOther, now });

        // Duplicate live `(nodeId, streamId)` is rejected by the partial unique index.
        const dupStream = yield* Effect.result(
          repo.createPreparing({
            runId: `run_${randomUUID()}`,
            workspaceId,
            nodeId,
            ownerUserId: owner,
            reservationId: randomUUID(),
            streamId: 42,
            keyGeneration: 1,
            reachSubnet: "192.168.10.64/27",
            aliases: ["redis"],
            gatewayHostId: "gw-host-a",
            gatewayHost: "127.0.0.1",
            gatewayPublicKey: "C".repeat(43) + "=",
            clientPublicKey: "D".repeat(43) + "=",
            sealedKeys: "sealed-dup",
            now,
          }),
        );
        expect(Result.isFailure(dupStream)).toBe(true);

        const updatedPreparing = yield* repo.updatePreparingEndpoint({
          runId,
          reachSubnet: "172.16.4.32/27",
          aliases: ["postgres", "redis"],
          gatewayHost: "127.0.0.1",
          gatewayPort: preparing.gatewayPort,
          sealedKeys: "sealed-gen-1-updated",
          now: new Date(now.getTime() + 50),
        });
        expect(updatedPreparing?.sealedKeys).toBe("sealed-gen-1-updated");

        const active = yield* repo.commitPrepared({
          runId,
          reachSubnet: "172.16.4.32/27",
          aliases: ["postgres", "redis"],
          peerAckedAliases: ["postgres"],
          gatewayHost: "127.0.0.1",
          gatewayPort: preparing.gatewayPort,
          now: new Date(now.getTime() + 100),
        });
        expect(active?.state).toBe("active");
        expect(active?.aliasesJson).toEqual(["postgres", "redis"]);
        expect(active?.peerAckedAliasesJson).toEqual(["postgres"]);
        // Claiming an already-committed active row returns null (prepare vs sweep safety).
        expect(
          yield* repo.claimAbandonedPreparing({
            runId,
            expectedReservationId: preparing.reservationId,
            now: new Date(now.getTime() + 120_000),
          }),
        ).toBeNull();
        const ackedRow = yield* repo.markPeerAliasesAcked({
          runId,
          aliases: ["postgres", "redis"],
          now: new Date(now.getTime() + 150),
        });
        expect(ackedRow?.peerAckedAliasesJson).toEqual(["postgres", "redis"]);
        expect((yield* repo.listActiveForWorkspace(workspaceId)).map((r) => r.runId)).toEqual([
          runId,
        ]);

        // Idempotent rotation staging: second stage call returns the FIRST pending keys unchanged.
        const staged1 = yield* repo.stagePendingRotation({
          runId,
          nodeId,
          ownerUserId: owner,
          expectedKeyGeneration: 1,
          pendingKeyGeneration: 2,
          pendingGatewayPublicKey: "E".repeat(43) + "=",
          pendingClientPublicKey: "F".repeat(43) + "=",
          pendingSealedKeys: "sealed-gen-2-first",
          now: new Date(now.getTime() + 200),
        });
        expect(staged1?.pendingKeyGeneration).toBe(2);
        expect(staged1?.pendingSealedKeys).toBe("sealed-gen-2-first");

        const staged2 = yield* repo.stagePendingRotation({
          runId,
          nodeId,
          ownerUserId: owner,
          expectedKeyGeneration: 1,
          pendingKeyGeneration: 2,
          pendingGatewayPublicKey: "G".repeat(43) + "=",
          pendingClientPublicKey: "H".repeat(43) + "=",
          pendingSealedKeys: "sealed-gen-2-second-should-be-ignored",
          now: new Date(now.getTime() + 300),
        });
        expect(staged2?.pendingSealedKeys).toBe("sealed-gen-2-first");

        const committed = yield* repo.commitPendingRotation({
          runId,
          expectedPendingKeyGeneration: 2,
          now: new Date(now.getTime() + 400),
        });
        expect(committed?.keyGeneration).toBe(2);
        expect(committed?.sealedKeys).toBe("sealed-gen-2-first");
        expect(committed?.pendingKeyGeneration).toBeNull();
        expect(committed?.rotatedAt).not.toBeNull();

        // Mark teardown pending: row remains `teardown_pending` until BOTH gateway removal and
        // peer teardown are durably confirmed.
        const pending = yield* repo.markTeardownPending({
          runId,
          nodeId,
          ownerUserId: owner,
          now: new Date(now.getTime() + 500),
        });
        expect(pending?.state).toBe("teardown_pending");
        expect(yield* repo.listActiveForNode({ nodeId, ownerUserId: owner })).toHaveLength(0);
        expect(yield* repo.listTeardownPendingForNode(nodeId)).toHaveLength(1);

        const afterGatewayRemoved = yield* repo.markGatewayRemoved({
          runId,
          now: new Date(now.getTime() + 550),
        });
        expect(afterGatewayRemoved?.state).toBe("teardown_pending");
        expect(afterGatewayRemoved?.gatewayRemovedAt).not.toBeNull();
        expect(afterGatewayRemoved?.peerTornDownAt).toBeNull();

        const closed = yield* repo.markPeerTornDown({
          runId,
          now: new Date(now.getTime() + 600),
        });
        expect(closed?.state).toBe("closed");
        expect(closed?.closedAt).not.toBeNull();

        // After closing, the same streamId can be reused for a fresh run on the node.
        const runId2 = `run_${randomUUID()}`;
        yield* repo.createPreparing({
          runId: runId2,
          workspaceId,
          nodeId,
          ownerUserId: owner,
          reservationId: randomUUID(),
          streamId: 42,
          keyGeneration: 1,
          reachSubnet: "192.168.4.64/27",
          aliases: ["api"],
          gatewayHost: "127.0.0.1",
          gatewayPort: 61522,
          gatewayPublicKey: "I".repeat(43) + "=",
          clientPublicKey: "J".repeat(43) + "=",
          sealedKeys: "sealed-run2",
          now: new Date(now.getTime() + 700),
        });
        // Node revocation stamps `peerTornDownAt` but keeps `teardown_pending` until the worker
        // actually removes the server-side Docker gateway and stamps `gatewayRemovedAt`.
        const revoked = yield* repo.markNodeRevoked({
          nodeId,
          now: new Date(now.getTime() + 800),
        });
        expect(revoked.map((row) => row.runId)).toEqual([runId2]);
        const afterRevoke = yield* repo.getByRunId(runId2);
        expect(afterRevoke?.state).toBe("teardown_pending");
        expect(afterRevoke?.peerTornDownAt).not.toBeNull();
        expect(afterRevoke?.gatewayRemovedAt).toBeNull();

        const afterWorkerGatewayCleanup = yield* repo.markGatewayRemoved({
          runId: runId2,
          now: new Date(now.getTime() + 850),
        });
        expect(afterWorkerGatewayCleanup?.state).toBe("closed");
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
