/**
 * `Workspaces` over a scripted control plane: one layer acts for whichever owner each fiber
 * names; `waitReady` reads once and then only when the workspace's events (or a `resync`) say to,
 * never on a timer while events are pushed; `execSync` is one request.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Queue, Ref } from "effect";
import { TestClock } from "effect/testing";

import { ActingOwner, RequestPriority } from "../context.js";
import {
  eventFrame,
  json,
  runWire,
  scriptedControlPlane,
  workspaceWire,
  type Route,
  type ScriptedControlPlane,
} from "../control-plane.fixture.js";
import { WorkspaceSettledError } from "../errors.js";
import * as WorkspacesLayer from "./layer.js";
import { Workspaces } from "./service.js";

const NOW = "2026-11-29T00:00:00.000Z";

const workspacesOver = (plane: ScriptedControlPlane) =>
  Effect.provide(WorkspacesLayer.layer.pipe(Layer.provide(plane.layer)));

/** Waits, on the live clock, until `check` holds: the scripted transport answers asynchronously. */
const eventually = (check: Effect.Effect<boolean>, attempts = 2_000): Effect.Effect<void> =>
  Effect.flatMap(check, (ok) => {
    if (ok) return Effect.void;
    if (attempts === 0) return Effect.die(new Error("condition never held"));
    return Effect.andThen(
      TestClock.withLive(Effect.sleep("1 millis")),
      eventually(check, attempts - 1),
    );
  });

const workspaceRoute =
  (status: Ref.Ref<string>): Route =>
  (request) =>
    request.method === "GET" && request.path === "/v1/workspaces/ws_1"
      ? Effect.map(Ref.get(status), (current) => json(workspaceWire(current)))
      : undefined;

describe("ActingOwner and RequestPriority", () => {
  it.effect("scope each call to its fiber's owner and priority, over one shared layer", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane((request) =>
        request.path.startsWith("/v1/workspaces/")
          ? Effect.succeed(
              json(workspaceWire("ready", { ownerUserId: request.query["ownerUserId"] })),
            )
          : undefined,
      );
      const read = Effect.flatMap(Workspaces, (workspaces) => workspaces.get("ws_1"));

      yield* Effect.all(
        [
          read.pipe(Effect.provideService(ActingOwner, "usr_alice")),
          read.pipe(
            Effect.provideService(ActingOwner, "usr_bob"),
            Effect.provideService(RequestPriority, "interactive"),
          ),
          read,
        ],
        { concurrency: "unbounded" },
      ).pipe(workspacesOver(plane));

      const requests = yield* plane.requests;
      const seen = requests.map((request) => [
        request.query["ownerUserId"],
        request.headers["x-sealant-request-priority"],
      ]);
      expect(seen).toHaveLength(3);
      expect(seen).toEqual(
        expect.arrayContaining([
          ["usr_alice", "normal"],
          ["usr_bob", "interactive"],
          // No owner named: the configured one.
          ["usr_default", "normal"],
        ]),
      );
    }),
  );
});

describe("Workspaces.waitReady", () => {
  it.effect("reads once, then again only when the workspace's events say it changed", () =>
    Effect.gen(function* () {
      const status = yield* Ref.make("running");
      const plane = yield* scriptedControlPlane(workspaceRoute(status));
      const events = yield* plane.openEvents;
      const waiting = yield* Effect.flatMap(Workspaces, (workspaces) =>
        workspaces.waitReady("ws_1"),
      ).pipe(workspacesOver(plane), Effect.forkChild);

      const reads = plane.count("/v1/workspaces/ws_1");
      yield* eventually(Effect.map(reads, (n) => n === 1));
      // Twenty seconds with nothing pushed: no read on a timer.
      yield* TestClock.adjust("20 seconds");
      expect(yield* reads).toBe(1);

      yield* Ref.set(status, "ready");
      yield* Queue.offer(
        events,
        eventFrame({
          type: "workspace.status",
          workspaceId: "ws_1",
          ownerUserId: "usr_default",
          updatedAt: NOW,
        }),
      );
      const details = yield* Fiber.join(waiting);
      expect(details.status).toBe("ready");
      expect(yield* reads).toBe(2);
      // It subscribed for this workspace and owner.
      const subscription = (yield* plane.requests).find((r) => r.path === "/v1/events");
      expect(subscription?.query).toMatchObject({
        ownerUserId: "usr_default",
        workspaceId: "ws_1",
      });
    }),
  );

  it.effect("reads again on resync, which says changes may have been missed", () =>
    Effect.gen(function* () {
      const status = yield* Ref.make("running");
      const plane = yield* scriptedControlPlane(workspaceRoute(status));
      const events = yield* plane.openEvents;
      const waiting = yield* Effect.flatMap(Workspaces, (workspaces) =>
        workspaces.waitReady("ws_1"),
      ).pipe(workspacesOver(plane), Effect.forkChild);
      yield* eventually(Effect.map(plane.count("/v1/workspaces/ws_1"), (n) => n === 1));

      // The change happened while the control plane was not listening: no event for it.
      yield* Ref.set(status, "ready");
      yield* Queue.offer(events, eventFrame({ type: "resync", reason: "listen-resumed" }, 2));
      expect((yield* Fiber.join(waiting)).status).toBe("ready");
    }),
  );

  it.effect(
    "fails with WorkspaceSettledError when the launch fails, with the control plane's reason",
    () =>
      Effect.gen(function* () {
        const plane = yield* scriptedControlPlane((request) =>
          request.path === "/v1/workspaces/ws_1"
            ? Effect.succeed(
                json(
                  workspaceWire("failed", {
                    error: { message: "image build failed", code: "image-build-failed" },
                  }),
                ),
              )
            : undefined,
        );
        yield* plane.openEvents;
        const error = yield* Effect.flatMap(Workspaces, (workspaces) =>
          workspaces.waitReady("ws_1"),
        ).pipe(workspacesOver(plane), Effect.flip);
        expect(error).toBeInstanceOf(WorkspaceSettledError);
        expect(error).toMatchObject({ status: "failed", error: { code: "image-build-failed" } });
      }),
  );
});

describe("Workspaces.execSync", () => {
  const answer = {
    run: runWire("completed", { exitCode: 1 }),
    results: [{ exitCode: 1, stdout: "", stderr: "not a git repository\n", truncated: false }],
  };

  it.effect("runs the commands in one request and answers with each one's exit and output", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane((request) =>
        request.method === "POST" ? Effect.succeed(json(answer)) : undefined,
      );
      const result = yield* Effect.flatMap(Workspaces, (workspaces) =>
        workspaces.execSync("ws_1", { commands: [{ executable: "git", args: ["status"] }] }),
      ).pipe(Effect.provideService(ActingOwner, "usr_alice"), workspacesOver(plane));

      expect(result.run.status).toBe("completed");
      expect(result.results).toEqual(answer.results);
      const requests = yield* plane.requests;
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: "POST",
        path: "/v1/workspaces/ws_1/exec-sync",
        body: {
          ownerUserId: "usr_alice",
          commands: [{ executable: "git", args: ["status"] }],
        },
      });
    }),
  );

  it.effect("as a user, takes its own route", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane((request) =>
        request.method === "POST" ? Effect.succeed(json(answer)) : undefined,
      );
      yield* Effect.flatMap(Workspaces, (workspaces) =>
        workspaces.execSyncAsUser("ws_1", {
          commands: [{ executable: "id", args: [] }],
          user: "40001",
        }),
      ).pipe(workspacesOver(plane));
      const [request] = yield* plane.requests;
      expect(request?.path).toBe("/v1/workspaces/ws_1/exec-sync-as-user");
      expect(request?.body).toMatchObject({ user: "40001", ownerUserId: "usr_default" });
    }),
  );
});
