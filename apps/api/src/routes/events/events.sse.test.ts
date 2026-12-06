/**
 * `GET /v1/events` served as the API serves it (the gate in front, the route over a bus), with the
 * bus's memory implementation standing in for the database's NOTIFYs.
 */
import type { ControlPlaneEvent } from "@sealant/api-contracts";
import {
  ControlPlaneEventBusLayer,
  ControlPlaneEventBusTest,
  type ControlPlaneBusEvent,
} from "@sealant/db";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect, it } from "vitest";

import {
  makeServicePrincipals,
  servicePrincipalMiddleware,
} from "../../services/service-principals.js";
import { ControlPlaneEventsRoute } from "./events.sse.js";

const KEY = "events-test-service-key";
const AUTH = { authorization: `Bearer ${KEY}` };

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

const serve = async () => {
  const scope = Effect.runSync(Scope.make());
  const bus = await Effect.runPromise(
    Layer.buildWithScope(ControlPlaneEventBusLayer.layerMemory, scope),
  );
  const control = Context.get(bus, ControlPlaneEventBusTest);
  const { handler, dispose } = HttpRouter.toWebHandler(
    ControlPlaneEventsRoute.pipe(Layer.provide(Layer.succeedContext(bus))),
    { disableLogger: true, middleware: servicePrincipalMiddleware(makeServicePrincipals(KEY)) },
  );
  disposers.push(async () => {
    await dispose();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
  return {
    publish: (event: ControlPlaneBusEvent) => Effect.runPromise(control.publish(event)),
    subscribers: () => Effect.runPromise(control.subscribers),
    get: (query: string, headers: Record<string, string> = AUTH) =>
      handler(new Request(`http://localhost/v1/events${query}`, { headers })),
  };
};

/** The frames of an open stream, one at a time, pings skipped. */
const framesOf = (response: Response) => {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    next: async (): Promise<{ event: string; id: string; data: unknown }> => {
      for (;;) {
        const end = buffered.indexOf("\n\n");
        if (end !== -1) {
          const raw = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          if (raw.startsWith(":")) continue;
          const fields = Object.fromEntries(
            raw.split("\n").map((line) => {
              const colon = line.indexOf(": ");
              return [line.slice(0, colon), line.slice(colon + 2)];
            }),
          );
          const field = (name: string): string => {
            const value = fields[name];
            if (value === undefined) throw new Error(`the frame has no ${name}: field`);
            return value;
          };
          return { event: field("event"), id: field("id"), data: JSON.parse(field("data")) };
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error("the stream ended");
        buffered += decoder.decode(chunk.value, { stream: true });
      }
    },
    cancel: () => reader.cancel(),
  };
};

/** The data of the next `count` frames of `stream`. */
const kept = async (stream: ReturnType<typeof framesOf>, count: number) => {
  const frames: unknown[] = [];
  for (let i = 0; i < count; i += 1) frames.push((await stream.next()).data);
  return frames;
};

const at = "2026-11-29T00:00:00.000Z";
const workspace = (ownerUserId: string, workspaceId: string): ControlPlaneEvent => ({
  type: "workspace.status",
  workspaceId,
  ownerUserId,
  updatedAt: at,
});
const run = (ownerUserId: string, workspaceId: string, runId: string): ControlPlaneEvent => ({
  type: "run.status",
  runId,
  workspaceId,
  ownerUserId,
  status: "running",
  updatedAt: at,
});
const session = (
  ownerUserId: string,
  workspaceId: string,
  runId: string,
  sessionId: string,
): ControlPlaneEvent => ({
  type: "session.status",
  sessionId,
  runId,
  workspaceId,
  ownerUserId,
  status: "exited",
  exitCode: 0,
  updatedAt: at,
});
const subscribed = { event: "resync", id: "1", data: { type: "resync", reason: "subscribed" } };

describe("GET /v1/events", () => {
  it("refuses a caller without a service key, and a query that names no person", async () => {
    const api = await serve();
    expect((await api.get("?ownerUserId=user_a", {})).status).toBe(401);
    expect(
      (await api.get("?ownerUserId=user_a", { authorization: "Bearer not-a-key" })).status,
    ).toBe(401);

    const missing = await api.get("");
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ _tag: "RequestRefusedError" });
    expect((await api.get("?ownerUserId=rdm:domain")).status).toBe(400);
    expect((await api.get("?ownerUserId=user_a&runId=")).status).toBe(400);
    expect(await api.subscribers()).toBe(0);
  });

  it("streams unbuffered, starting with `subscribed`, and sends an owner only its own events, never the control plane's", async () => {
    const api = await serve();
    const response = await api.get("?ownerUserId=user_a");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const a = framesOf(response);
    const b = framesOf(await api.get("?ownerUserId=user_b"));
    expect(await a.next()).toEqual(subscribed);
    expect(await b.next()).toEqual(subscribed);

    await api.publish(workspace("user_b", "ws_b"));
    // The control plane's own events (token/node revocation, node replacement) are never sent, even to their owner.
    await api.publish({
      type: "access_token.revoked",
      tokenId: "tok_a",
      ownerUserId: "user_a",
      updatedAt: at,
    });
    await api.publish({
      type: "compute_node.revoked",
      nodeId: "node_a",
      ownerUserId: "user_a",
      updatedAt: at,
    });
    await api.publish({
      type: "compute_node.connected",
      nodeId: "node_a",
      ownerUserId: "user_a",
      connectionId: "conn_a",
      updatedAt: at,
    });
    await api.publish(workspace("user_a", "ws_a"));
    expect(await a.next()).toEqual({
      event: "workspace.status",
      id: "2",
      data: workspace("user_a", "ws_a"),
    });
    expect(await b.next()).toEqual({
      event: "workspace.status",
      id: "2",
      data: workspace("user_b", "ws_b"),
    });
  });

  it("keeps only the events a filter names, and always sends `resync`", async () => {
    const api = await serve();
    const byRun = framesOf(await api.get("?ownerUserId=user_a&runId=run_1"));
    const byWorkspace = framesOf(await api.get("?ownerUserId=user_a&workspaceId=ws_1"));
    const bySession = framesOf(await api.get("?ownerUserId=user_a&sessionId=sess_1"));
    for (const stream of [byRun, byWorkspace, bySession])
      expect(await stream.next()).toEqual(subscribed);

    await api.publish(workspace("user_a", "ws_2"));
    await api.publish(run("user_a", "ws_2", "run_2"));
    await api.publish(run("user_b", "ws_1", "run_1"));
    await api.publish(workspace("user_a", "ws_1"));
    await api.publish(session("user_a", "ws_1", "run_1", "sess_2"));
    await api.publish(run("user_a", "ws_1", "run_1"));
    await api.publish(session("user_a", "ws_1", "run_1", "sess_1"));
    await api.publish({ type: "resync", reason: "listen-lost" });

    const lost = { type: "resync", reason: "listen-lost" };
    expect(await kept(byRun, 4)).toEqual([
      session("user_a", "ws_1", "run_1", "sess_2"),
      run("user_a", "ws_1", "run_1"),
      session("user_a", "ws_1", "run_1", "sess_1"),
      lost,
    ]);
    expect(await kept(byWorkspace, 5)).toEqual([
      workspace("user_a", "ws_1"),
      session("user_a", "ws_1", "run_1", "sess_2"),
      run("user_a", "ws_1", "run_1"),
      session("user_a", "ws_1", "run_1", "sess_1"),
      lost,
    ]);
    expect(await kept(bySession, 2)).toEqual([session("user_a", "ws_1", "run_1", "sess_1"), lost]);
  });

  it("lets go of its subscription when the client goes away", async () => {
    const api = await serve();
    const stream = framesOf(await api.get("?ownerUserId=user_a"));
    expect(await stream.next()).toEqual(subscribed);
    expect(await api.subscribers()).toBe(1);

    await stream.cancel();
    await expect.poll(() => api.subscribers()).toBe(0);
  });
});
