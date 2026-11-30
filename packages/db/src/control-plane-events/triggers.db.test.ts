/**
 * The control-plane event triggers (migration `control_plane_events`) and the bus that listens for
 * them, against a real, migrated Postgres. Gated on SEALANT_TEST_DATABASE_URL (a disposable
 * database; rows go under a fresh owner, removed at the end).
 *
 * It checks that each lifecycle write sends its event, decoded as the wire contract says, that a
 * write leaving the status alone sends nothing, that an access token's revocation sends
 * `access_token.revoked` once, and that a listen backend killed under the bus is
 * told as `listen-lost` and `listen-resumed`, with events flowing again after it.
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/control-plane-events
 */
import { randomUUID } from "node:crypto";

import * as PgClient from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect, Layer, Queue, Redacted, Schedule, Stream } from "effect";

import { SealantDB, SealantDBLive } from "../client.js";
import { user } from "../schema/auth.js";
import {
  accessTokens,
  runs,
  workspaceAttempts,
  workspaceRunLinks,
  workspaceSessions,
  workspaces,
} from "../schema/control-plane.js";
import { workspaceRuntimeInstances } from "../schema/workspace-build-jobs.js";
import * as ControlPlaneEventBusLayer from "./layer.js";
import {
  CONTROL_PLANE_EVENTS_CHANNEL,
  ControlPlaneEventBus,
  type ControlPlaneBusEvent,
} from "./service.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const TestLayer = Layer.mergeAll(ControlPlaneEventBusLayer.layer, SealantDBLive).pipe(
  Layer.provideMerge(PgClient.layer({ url: Redacted.make(DATABASE_URL ?? "") })),
);

/** The backends whose last statement was a LISTEN on the channel: the bus's. */
const listenBackends = Effect.gen(function* () {
  const pg = yield* PgClient.PgClient;
  return yield* pg<{ readonly pid: number }>`
    SELECT pid FROM pg_stat_activity
    WHERE pid <> pg_backend_pid() AND query ILIKE ${`LISTEN %${CONTROL_PLANE_EVENTS_CHANNEL}%`}`;
});

const awaitListening = listenBackends.pipe(
  Effect.repeat({
    schedule: Schedule.spaced("50 millis"),
    until: (backends) => backends.length > 0,
  }),
);

describe.skipIf(DATABASE_URL === undefined)("control-plane event triggers (Postgres)", () => {
  it.live(
    "send each lifecycle change once, and the bus listens again after its backend is killed",
    () =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const bus = yield* ControlPlaneEventBus;
        const id = randomUUID();
        const owner = `user_${id}`;
        const workspaceId = `ws_${id}`;
        const attemptId = `att_${id}`;
        const runId = `run_${id}`;
        const sessionId = `sess_${id}`;

        // Only this owner's events and resyncs: other suites write to the same database.
        const received = yield* Queue.unbounded<ControlPlaneBusEvent>();
        const payloadSizes: number[] = [];
        yield* Stream.unwrap(bus.subscribe).pipe(
          Stream.filter((event) => event.type === "resync" || event.ownerUserId === owner),
          Stream.runForEach((event) => {
            payloadSizes.push(JSON.stringify(event).length);
            return Queue.offer(received, event);
          }),
          Effect.forkScoped,
        );
        const next = Queue.take(received).pipe(Effect.timeout("10 seconds"));
        /** The next event that is not a resync about the listen (the first LISTEN may race us). */
        const nextChange = Effect.gen(function* () {
          for (;;) {
            const event = yield* next;
            if (event.type !== "resync") return event;
          }
        });

        expect(yield* next).toEqual({ type: "resync", reason: "subscribed" });
        yield* awaitListening;
        yield* Effect.addFinalizer(() =>
          Effect.orDie(db.delete(user).where(eq(user.id, owner))).pipe(Effect.ignore),
        );

        yield* db
          .insert(user)
          .values({ id: owner, name: "events", email: `${owner}@example.test` });
        yield* db.insert(workspaces).values({ id: workspaceId, ownerUserId: owner });
        const workspaceEvent = {
          type: "workspace.status",
          workspaceId,
          ownerUserId: owner,
          updatedAt: expect.any(String),
        };
        expect(yield* nextChange).toEqual(workspaceEvent);

        // An attempt is the workspace's once it is linked; its status changes are the workspace's.
        yield* db.insert(workspaceAttempts).values({ id: attemptId, ownerUserId: owner });
        yield* db.insert(workspaceRunLinks).values({ workspaceId, runId: attemptId });
        expect(yield* nextChange).toEqual(workspaceEvent);
        yield* db
          .update(workspaceAttempts)
          .set({ status: "running" })
          .where(eq(workspaceAttempts.id, attemptId));
        expect(yield* nextChange).toEqual(workspaceEvent);
        yield* db.insert(workspaceRuntimeInstances).values({ runId: attemptId });
        expect(yield* nextChange).toEqual(workspaceEvent);
        yield* db
          .update(workspaceRuntimeInstances)
          .set({ status: "ready" })
          .where(eq(workspaceRuntimeInstances.runId, attemptId));
        expect(yield* nextChange).toEqual(workspaceEvent);

        yield* db
          .insert(runs)
          .values({ id: runId, workspaceId, ownerUserId: owner, harnessId: "claude-code" });
        expect(yield* nextChange).toEqual({
          type: "run.status",
          runId,
          workspaceId,
          ownerUserId: owner,
          status: "queued",
          updatedAt: expect.any(String),
        });
        // Writes that leave every reported status alone send nothing: the next event is the session's.
        yield* db.update(runs).set({ errorMessage: "unrelated" }).where(eq(runs.id, runId));
        yield* db
          .update(workspaceAttempts)
          .set({ cancelReason: "unrelated" })
          .where(eq(workspaceAttempts.id, attemptId));
        yield* db
          .update(workspaceRuntimeInstances)
          .set({ endpoint: "unrelated" })
          .where(eq(workspaceRuntimeInstances.runId, attemptId));
        yield* db.insert(workspaceSessions).values({
          id: sessionId,
          workspaceId,
          runId,
          ownerUserId: owner,
          argv: ["bash"],
          cols: 80,
          rows: 24,
        });
        expect(yield* nextChange).toEqual({
          type: "session.status",
          sessionId,
          runId,
          workspaceId,
          ownerUserId: owner,
          status: "starting",
          updatedAt: expect.any(String),
        });
        yield* db
          .update(workspaceSessions)
          .set({ status: "exited", exitCode: 0 })
          .where(eq(workspaceSessions.id, sessionId));
        expect(yield* nextChange).toMatchObject({
          type: "session.status",
          status: "exited",
          exitCode: 0,
        });

        // A token's revocation is sent once: revoking it again, or any other write, sends nothing.
        const tokenId = `tok_${id}`;
        yield* db.insert(accessTokens).values({
          id: tokenId,
          ownerUserId: owner,
          tokenHash: `hash_${id}`,
          scopes: ["session:read"],
        });
        yield* db.update(accessTokens).set({ name: "renamed" }).where(eq(accessTokens.id, tokenId));
        yield* db
          .update(accessTokens)
          .set({ revokedAt: new Date() })
          .where(eq(accessTokens.id, tokenId));
        expect(yield* nextChange).toEqual({
          type: "access_token.revoked",
          tokenId,
          ownerUserId: owner,
          updatedAt: expect.any(String),
        });
        yield* db
          .update(accessTokens)
          .set({ revokedAt: new Date() })
          .where(eq(accessTokens.id, tokenId));

        // A write rolled back sends nothing: NOTIFY is delivered at COMMIT.
        yield* db
          .transaction(() =>
            Effect.gen(function* () {
              yield* db.update(runs).set({ status: "failed" }).where(eq(runs.id, runId));
              return yield* Effect.fail("roll back");
            }),
          )
          .pipe(Effect.ignore);

        // Kill the bus's listen backend under it: it says so, and listens again.
        const pg = yield* PgClient.PgClient;
        for (const backend of yield* listenBackends) {
          yield* pg`SELECT pg_terminate_backend(${backend.pid})`;
        }
        expect(yield* next).toEqual({ type: "resync", reason: "listen-lost" });
        expect(yield* next).toEqual({ type: "resync", reason: "listen-resumed" });

        yield* db.update(runs).set({ status: "completed" }).where(eq(runs.id, runId));
        expect(yield* nextChange).toMatchObject({ type: "run.status", status: "completed" });

        expect(Math.max(...payloadSizes)).toBeLessThan(512);
      }).pipe(
        // The rows' cleanup and the subscriber end before the layer closes the pool.
        Effect.scoped,
        Effect.provide(TestLayer),
      ),
    30_000,
  );
});
