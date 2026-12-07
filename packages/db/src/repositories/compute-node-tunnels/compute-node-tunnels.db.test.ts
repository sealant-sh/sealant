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

        const preparing = yield* repo.createPreparing({
          runId,
          nodeId,
          ownerUserId: owner,
          reservationId: randomUUID(),
          streamId: 42,
          keyGeneration: 1,
          reachSubnet: "172.16.4.32/27",
          aliases: ["postgres"],
          gatewayHost: "127.0.0.1",
          gatewayPort: 61520,
          gatewayPublicKey: "A".repeat(43) + "=",
          clientPublicKey: "B".repeat(43) + "=",
          sealedKeys: "sealed-gen-1",
          now,
        });
        expect(preparing.state).toBe("preparing");

        // Duplicate live `(nodeId, streamId)` is rejected by the partial unique index.
        const dupStream = yield* Effect.result(
          repo.createPreparing({
            runId: `run_${randomUUID()}`,
            nodeId,
            ownerUserId: owner,
            reservationId: randomUUID(),
            streamId: 42,
            keyGeneration: 1,
            reachSubnet: "192.168.10.64/27",
            aliases: ["redis"],
            gatewayHost: "127.0.0.1",
            gatewayPort: 61521,
            gatewayPublicKey: "C".repeat(43) + "=",
            clientPublicKey: "D".repeat(43) + "=",
            sealedKeys: "sealed-dup",
            now,
          }),
        );
        expect(Result.isFailure(dupStream)).toBe(true);

        const active = yield* repo.commitPrepared({
          runId,
          reachSubnet: "172.16.4.32/27",
          aliases: ["postgres", "redis"],
          gatewayHost: "127.0.0.1",
          gatewayPort: 61520,
          now: new Date(now.getTime() + 100),
        });
        expect(active?.state).toBe("active");
        expect(active?.aliasesJson).toEqual(["postgres", "redis"]);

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

        // Mark teardown pending and verify listing + closing.
        const pending = yield* repo.markTeardownPending({
          runId,
          nodeId,
          ownerUserId: owner,
          now: new Date(now.getTime() + 500),
        });
        expect(pending?.state).toBe("teardown_pending");
        expect(yield* repo.listActiveForNode({ nodeId, ownerUserId: owner })).toHaveLength(0);
        expect(yield* repo.listTeardownPendingForNode(nodeId)).toHaveLength(1);

        const closed = yield* repo.markClosed({
          runId,
          now: new Date(now.getTime() + 600),
        });
        expect(closed?.state).toBe("closed");

        // After closing, the same streamId can be reused for a fresh run on the node.
        const runId2 = `run_${randomUUID()}`;
        yield* repo.createPreparing({
          runId: runId2,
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
        const revoked = yield* repo.markNodeRevoked({
          nodeId,
          now: new Date(now.getTime() + 800),
        });
        expect(revoked).toEqual([runId2]);
        expect((yield* repo.getByRunId(runId2))?.state).toBe("closed");
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
