/**
 * The telemetry ingest leases against a real, migrated Postgres: two workers claiming one run at
 * once get one lease between them, the holder renews and releases it, and an expired lease goes
 * to the next claimant. Opening a run's epoch sends `run.recording`. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable database; rows go under a fresh owner, removed at the
 * end).
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/telemetry-ingest-leases
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect, Fiber, Layer, Stream } from "effect";

import { SealantDB } from "../client/service.js";
import * as SealantDBLayer from "../client/layer.js";
import * as ControlPlaneEventBusLayer from "../control-plane-events/layer.js";
import { ControlPlaneEventBus } from "../control-plane-events/service.js";
import { user } from "../schema/auth.js";
import { runs, workspaces } from "../schema/control-plane.js";
import { telemetryRunEpochs } from "../schema/telemetry.js";
import { ownPgClient } from "../testing/own-pg-client.js";
import * as TelemetryIngestLeasesLayer from "./layer.js";
import { TelemetryIngestLeases } from "./service.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

// Its own client: another suite's listener on the server can't stand in for this bus's.
const { layer: PgLayer, awaitListening } = ownPgClient(DATABASE_URL ?? "");

const TestLayer = Layer.mergeAll(
  TelemetryIngestLeasesLayer.layer,
  ControlPlaneEventBusLayer.layer,
).pipe(Layer.provideMerge(SealantDBLayer.layer), Layer.provideMerge(PgLayer));

const TTL = 30_000;

/** A fresh owner, workspace and run, removed with the owner when the test ends. */
const seedRun = Effect.gen(function* () {
  const db = yield* SealantDB;
  const id = randomUUID();
  const owner = `user_${id}`;
  const workspaceId = `ws_${id}`;
  const runId = `run_${id}`;
  yield* Effect.addFinalizer(() =>
    Effect.orDie(db.delete(user).where(eq(user.id, owner))).pipe(Effect.ignore),
  );
  yield* db.insert(user).values({ id: owner, name: "leases", email: `${owner}@example.test` });
  yield* db.insert(workspaces).values({ id: workspaceId, ownerUserId: owner });
  yield* db
    .insert(runs)
    .values({ id: runId, workspaceId, ownerUserId: owner, harnessId: "session" });
  return { owner, workspaceId, runId };
});

describe.skipIf(DATABASE_URL === undefined)("telemetry ingest leases (Postgres)", () => {
  it.live("give a run to one of two workers claiming it at once", () =>
    Effect.gen(function* () {
      const leases = yield* TelemetryIngestLeases;
      const { runId } = yield* seedRun;
      const now = new Date();

      const [a, b] = yield* Effect.all(
        [
          leases.claim({ runId, owner: "worker-a", now, ttlMillis: TTL }),
          leases.claim({ runId, owner: "worker-b", now, ttlMillis: TTL }),
        ],
        { concurrency: "unbounded" },
      );
      expect([a, b].filter(Boolean)).toHaveLength(1);
    }).pipe(
      // The rows' cleanup ends before the layer closes the pool.
      Effect.scoped,
      Effect.provide(TestLayer),
    ),
  );

  it.live("let the holder renew and release, and hand an expired lease on", () =>
    Effect.gen(function* () {
      const leases = yield* TelemetryIngestLeases;
      const { runId } = yield* seedRun;
      const t0 = new Date();
      const later = (millis: number) => new Date(t0.getTime() + millis);

      expect(yield* leases.claim({ runId, owner: "a", now: t0, ttlMillis: TTL })).toBe(true);
      // Held: a claims again (its own), b cannot, and only a renews.
      expect(yield* leases.claim({ runId, owner: "a", now: later(1), ttlMillis: TTL })).toBe(true);
      expect(yield* leases.claim({ runId, owner: "b", now: later(1), ttlMillis: TTL })).toBe(false);
      expect(yield* leases.renew({ runId, owner: "b", now: later(2), ttlMillis: TTL })).toBe(false);
      expect(yield* leases.renew({ runId, owner: "a", now: later(10_000), ttlMillis: TTL })).toBe(
        true,
      );
      // The renewal moved the expiry: still a's just before it.
      expect(yield* leases.claim({ runId, owner: "b", now: later(39_999), ttlMillis: TTL })).toBe(
        false,
      );
      // Expired: b takes it, and a's renewal and release no longer touch it.
      expect(yield* leases.claim({ runId, owner: "b", now: later(40_000), ttlMillis: TTL })).toBe(
        true,
      );
      expect(yield* leases.renew({ runId, owner: "a", now: later(40_001), ttlMillis: TTL })).toBe(
        false,
      );
      yield* leases.release({ runId, owner: "a" });
      expect(yield* leases.claim({ runId, owner: "c", now: later(40_002), ttlMillis: TTL })).toBe(
        false,
      );
      // Released by its holder: free at once.
      yield* leases.release({ runId, owner: "b" });
      expect(yield* leases.claim({ runId, owner: "c", now: later(40_003), ttlMillis: TTL })).toBe(
        true,
      );
    }).pipe(
      // The rows' cleanup ends before the layer closes the pool.
      Effect.scoped,
      Effect.provide(TestLayer),
    ),
  );

  it.live("send run.recording when a run's epoch opens", () =>
    Effect.gen(function* () {
      const db = yield* SealantDB;
      const bus = yield* ControlPlaneEventBus;
      const events = yield* bus.subscribe;
      const { owner, workspaceId, runId } = yield* seedRun;
      const recording = yield* events.pipe(
        Stream.filter((event) => event.type === "run.recording" && event.runId === runId),
        Stream.take(1),
        Stream.runCollect,
        Effect.timeout("10 seconds"),
        Effect.forkScoped,
      );
      yield* awaitListening;

      const epoch = {
        id: `tep_${runId}`,
        runId,
        runtimeId: "rt_1",
        schemaVersion: 0,
        status: "open" as const,
      };
      yield* db.insert(telemetryRunEpochs).values(epoch);
      // A recorder reconnecting re-inserts the epoch as a no-op, which sends nothing.
      yield* db.insert(telemetryRunEpochs).values(epoch).onConflictDoNothing();

      expect(yield* Fiber.join(recording)).toEqual([
        {
          type: "run.recording",
          runId,
          workspaceId,
          ownerUserId: owner,
          updatedAt: expect.any(String),
        },
      ]);
    }).pipe(
      // The rows' cleanup ends before the layer closes the pool.
      Effect.scoped,
      Effect.provide(TestLayer),
    ),
  );
});
