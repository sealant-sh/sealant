/**
 * Creating a workspace from `CreateOptions`, stopping one, and reading a run's record, as Effects
 * over one shared client: each call acts for its fiber's `ActingOwner` with its
 * `RequestPriority`, a create sends once and never waits, and a stop answers once the workspace
 * reports it stopped.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { opencode } from "../harness.js";
import * as SealantApiClientLayer from "./api-client/layer.js";
import { ActingOwner, RequestPriority } from "./context.js";
import {
  json,
  type RecordedRequest,
  type Route,
  scriptedControlPlane,
  type ScriptedControlPlane,
  workspaceWire,
} from "./control-plane.fixture.js";
import * as SealantEventsLayer from "./events/layer.js";
import { runRecordCommands, runRecordLoss, runRecordTranscript } from "./run-record.js";
import { createWorkspace, stopWorkspace } from "./workspace-lifecycle.js";

const ownerOf = (request: RecordedRequest): string | undefined => {
  const body = request.body;
  const fromBody =
    typeof body === "object" && body !== null && "ownerUserId" in body
      ? body.ownerUserId
      : undefined;
  return request.query["ownerUserId"] ?? (typeof fromBody === "string" ? fromBody : undefined);
};

const timelineEntry = (sequence: number, kind: string, ref: Record<string, unknown>) => ({
  eventId: `evt_${sequence}`,
  sequence: String(sequence),
  occurredAt: String(sequence),
  kind,
  summary: kind,
  processId: "proc_1",
  captureMethod: 1,
  confidence: 1,
  ref,
});

const routes: Route = (request) => {
  if (request.method === "POST" && request.path === "/v1/workspaces")
    return Effect.succeed(
      json(
        {
          workspaceId: "ws_1",
          name: "billing",
          status: "queued",
          registryId: "default",
          repository: "billing-service",
          tag: "sdk-1",
          runId: "run_launch",
        },
        202,
      ),
    );
  if (request.method === "POST" && request.path === "/v1/workspaces/ws_1/stop")
    return Effect.succeed(json({ workspaceId: "ws_1", status: "running" }, 202));
  if (request.method === "GET" && request.path === "/v1/workspaces/ws_1")
    return Effect.succeed(json(workspaceWire("stopped", { ownerUserId: ownerOf(request) })));
  if (request.method === "GET" && request.path === "/v1/runs/run_1/timeline")
    return Effect.succeed(
      json({
        items: [
          timelineEntry(1, "processStarted", { executable: "npm", args: [], argCount: 1 }),
          timelineEntry(2, "processExited", { exitCode: 0, durationMicros: "1500000" }),
        ],
      }),
    );
  if (request.method === "GET" && request.path === "/v1/runs/run_1/loss")
    return Effect.succeed(
      json({
        runId: "run_1",
        droppedEventCount: "0",
        sequenceGapCount: 0,
        watchOverflowCount: 0,
        earlyClose: false,
        spans: [],
      }),
    );
  return undefined;
};

const over = (plane: ScriptedControlPlane) =>
  Effect.provide(
    Layer.mergeAll(SealantApiClientLayer.layer, SealantEventsLayer.layer).pipe(
      Layer.provideMerge(plane.layer),
    ),
  );

/** What each request was, for whom, at which priority. */
const seen = (plane: ScriptedControlPlane) =>
  Effect.map(plane.requests, (requests) =>
    requests
      .filter((request) => request.path !== "/v1/events")
      .map((request) => [
        request.method,
        request.path,
        ownerOf(request),
        request.headers["x-sealant-request-priority"],
      ]),
  );

describe("createWorkspace", () => {
  it.effect("sends the create once, for the fiber's owner and priority, and does not wait", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane(routes);
      const created = yield* createWorkspace({
        repository: "github.com/acme/billing-service",
        harness: opencode(),
        idempotencyKey: "launch-1",
      }).pipe(
        Effect.provideService(ActingOwner, "usr_alice"),
        Effect.provideService(RequestPriority, "interactive"),
        over(plane),
      );
      expect(created).toMatchObject({ workspaceId: "ws_1", name: "billing", status: "queued" });
      expect(yield* seen(plane)).toEqual([["POST", "/v1/workspaces", "usr_alice", "interactive"]]);
      const [request] = yield* plane.requests;
      expect(request?.headers["idempotency-key"]).toBe("launch-1");
    }),
  );

  it.effect("refuses options the SDK cannot send, before sending anything", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane(routes);
      const error = yield* createWorkspace({ harness: opencode() }).pipe(over(plane), Effect.flip);
      expect(error).toMatchObject({ code: "invalid_create_options" });
      expect(yield* plane.requests).toEqual([]);
    }),
  );
});

describe("stopWorkspace", () => {
  it.effect("stops the workspace for the fiber's owner and answers once it reports stopped", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane(routes);
      yield* plane.openEvents;
      const stopped = yield* stopWorkspace("ws_1", { discardUnsaved: true }).pipe(
        Effect.provideService(ActingOwner, "usr_bob"),
        over(plane),
      );
      expect(stopped).toEqual({ state: "stopped" });
      expect(yield* seen(plane)).toEqual([
        ["POST", "/v1/workspaces/ws_1/stop", "usr_bob", "interactive"],
        ["GET", "/v1/workspaces/ws_1", "usr_bob", "normal"],
      ]);
      const [stop] = yield* plane.requests;
      expect(stop?.body).toMatchObject({ discardUnsaved: true });
    }),
  );
});

describe("the run record as Effects", () => {
  it.effect("reads the commands, transcript and loss for the fiber's owner", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane(routes);
      const [commands, transcript, loss] = yield* Effect.all(
        [runRecordCommands("run_1"), runRecordTranscript("run_1"), runRecordLoss("run_1")],
        { concurrency: 1 },
      ).pipe(Effect.provideService(ActingOwner, "usr_carol"), over(plane));
      expect(commands).toEqual([
        expect.objectContaining({ executable: "npm", exitCode: 0, durationMs: 1500 }),
      ]);
      expect(transcript).toContain("completed (exit 0)");
      expect(loss).toEqual({ complete: true, spans: [] });
      expect((yield* seen(plane)).map(([, path, owner]) => [path, owner])).toEqual([
        ["/v1/runs/run_1/timeline", "usr_carol"],
        ["/v1/runs/run_1/timeline", "usr_carol"],
        ["/v1/runs/run_1/loss", "usr_carol"],
      ]);
    }),
  );
});
