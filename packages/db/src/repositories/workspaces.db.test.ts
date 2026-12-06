/**
 * A workspace's status write against a real, migrated Postgres: a write for an attempt a restart
 * replaced, or from a status it does not expect, changes nothing. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable database; rows go under a fresh owner, removed at the
 * end).
 */
import { randomUUID } from "node:crypto";

import * as PgClient from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect, Layer, Redacted } from "effect";

import * as SealantDBLayer from "../client/layer.js";
import { SealantDB } from "../client/service.js";
import { user } from "../schema/auth.js";
import * as WorkspaceAttemptRepoLayer from "./workspace-attempts/layer.js";
import { WorkspaceAttemptRepo } from "./workspace-attempts/service.js";
import * as WorkspaceRepoLayer from "./workspaces/layer.js";
import { WorkspaceRepo } from "./workspaces/service.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const TestLayer = Layer.mergeAll(WorkspaceRepoLayer.layer, WorkspaceAttemptRepoLayer.layer).pipe(
  // The test yields `SealantDB`, so it is merged; nothing yields the Pg client under it.
  Layer.provideMerge(SealantDBLayer.layer),
  Layer.provide(PgClient.layer({ url: Redacted.make(DATABASE_URL ?? "") })),
);

describe.skipIf(DATABASE_URL === undefined)("a workspace's status write (Postgres)", () => {
  it.live("leaves a restarted workspace queued when a write for its old attempt lands late", () =>
    Effect.gen(function* () {
      const db = yield* SealantDB;
      const workspaces = yield* WorkspaceRepo;
      const attempts = yield* WorkspaceAttemptRepo;
      const id = randomUUID();
      const owner = `user_${id}`;
      yield* Effect.addFinalizer(() =>
        Effect.orDie(db.delete(user).where(eq(user.id, owner))).pipe(Effect.ignore),
      );
      yield* db.insert(user).values({ id: owner, name: "status", email: `${owner}@example.test` });
      const workspace = yield* workspaces.createWorkspace({
        id: `ws_${id}`,
        name: "status",
        ownerUserId: owner,
      });
      const link = (attemptId: string) =>
        Effect.gen(function* () {
          yield* attempts.createQueuedAttempt({ id: attemptId, ownerUserId: owner });
          yield* workspaces.linkWorkspaceAttempt({ workspaceId: workspace.id, attemptId });
        });
      const oldAttempt = `att_old_${id}`;
      const newAttempt = `att_new_${id}`;
      yield* link(oldAttempt);
      yield* workspaces.setWorkspaceStatus({ id: workspace.id, status: "ready" });

      // A restart links a new attempt and queues the workspace.
      yield* link(newAttempt);
      yield* workspaces.setWorkspaceStatus({ id: workspace.id, status: "queued" });

      // A write for the old attempt lands late: nothing changes.
      const staleStop = yield* workspaces.setWorkspaceStatus({
        id: workspace.id,
        status: "stopped",
        ifLatestRunId: oldAttempt,
      });
      expect(staleStop).toBeNull();
      expect((yield* workspaces.getWorkspaceById(workspace.id))?.status).toBe("queued");

      // The person stops it; the new attempt's failed publish then finds it no longer queued.
      yield* workspaces.setWorkspaceStatus({ id: workspace.id, status: "stopped" });
      const lateFailure = yield* workspaces.setWorkspaceStatus({
        id: workspace.id,
        status: "failed",
        ifLatestRunId: newAttempt,
        ifStatusIn: ["queued"],
      });
      expect(lateFailure).toBeNull();
      expect((yield* workspaces.getWorkspaceById(workspace.id))?.status).toBe("stopped");

      // The current attempt's write, from the status it expects, lands.
      yield* workspaces.setWorkspaceStatus({ id: workspace.id, status: "queued" });
      const failed = yield* workspaces.setWorkspaceStatus({
        id: workspace.id,
        status: "failed",
        ifLatestRunId: newAttempt,
        ifStatusIn: ["queued"],
      });
      expect(failed?.status).toBe("failed");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
