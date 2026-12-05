/**
 * A scripted control plane for the Effect services' tests: an `HttpClient` that records every
 * request and answers it from the test's routes, with no network. An event stream is a queue of
 * SSE text the test offers to, so it can cut, end or feed a connection; each connection to
 * `GET /v1/events` takes the next queue the test opened.
 */
import type { ControlPlaneEvent } from "@sealant/api-contracts";
import { Effect, Layer, Queue, Ref, Stream, type Cause } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";

import { SealantConfig } from "./config/service.js";
import * as SealantConfigLayer from "./config/layer.js";

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export type Route = (request: RecordedRequest) => Effect.Effect<Response> | undefined;

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** An SSE frame for an event, as `GET /v1/events` writes it. */
export const eventFrame = (event: ControlPlaneEvent, id = 1): string =>
  `event: ${event.type}\nid: ${String(id)}\ndata: ${JSON.stringify(event)}\n\n`;

export const subscribed = eventFrame({ type: "resync", reason: "subscribed" });

/** One event-stream connection the test drives: offer frames, `Queue.end` to cut it cleanly. */
export type EventConnection = Queue.Queue<string, Cause.Done>;

const bodyOf = (request: HttpClientRequest.HttpClientRequest): unknown => {
  const body = request.body;
  if (!("body" in body) || !(body.body instanceof Uint8Array)) return undefined;
  return JSON.parse(new TextDecoder().decode(body.body));
};

export const sseResponse = (connection: EventConnection): Response =>
  new Response(Stream.toReadableStream(Stream.fromQueue(connection).pipe(Stream.encodeText)), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

export interface ScriptedControlPlane {
  readonly requests: Effect.Effect<ReadonlyArray<RecordedRequest>>;
  /** Requests to `path` so far. */
  readonly count: (path: string) => Effect.Effect<number>;
  /** Opens the event-stream connection the next `GET /v1/events` gets, `subscribed` already sent. */
  readonly openEvents: Effect.Effect<EventConnection>;
  readonly layer: Layer.Layer<HttpClient.HttpClient | SealantConfig>;
}

/**
 * The scripted control plane. `GET /v1/events` takes the next connection from `openEvents`; any
 * other request goes to `routes`, and one no route answers is a 404.
 */
export const scriptedControlPlane = (
  routes: Route,
  options: {
    readonly ownerUserId?: string;
    /** `false`: `GET /v1/events` goes to `routes` like any request, as on an older control plane. */
    readonly events?: boolean;
  } = {},
): Effect.Effect<ScriptedControlPlane> =>
  Effect.gen(function* () {
    const recorded = yield* Ref.make<ReadonlyArray<RecordedRequest>>([]);
    const connections = yield* Queue.unbounded<EventConnection>();

    const client = HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const entry: RecordedRequest = {
          method: request.method,
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
          headers: request.headers,
          body: bodyOf(request),
        };
        yield* Ref.update(recorded, (all) => [...all, entry]);
        if (options.events !== false && entry.method === "GET" && entry.path === "/v1/events") {
          const connection = yield* Queue.take(connections);
          return HttpClientResponse.fromWeb(request, sseResponse(connection));
        }
        const answer = routes(entry);
        const response = answer === undefined ? json({ message: "no route" }, 404) : yield* answer;
        return HttpClientResponse.fromWeb(request, response);
      }),
    );

    return {
      requests: Ref.get(recorded),
      count: (path) =>
        Effect.map(Ref.get(recorded), (all) => all.filter((entry) => entry.path === path).length),
      openEvents: Effect.gen(function* () {
        const connection = yield* Queue.unbounded<string, Cause.Done>();
        yield* Queue.offer(connection, subscribed);
        yield* Queue.offer(connections, connection);
        return connection;
      }),
      layer: Layer.merge(
        Layer.succeed(HttpClient.HttpClient, client),
        SealantConfigLayer.layer({
          baseUrl: "http://control-plane.test",
          ownerUserId: options.ownerUserId ?? "usr_default",
        }),
      ),
    };
  });

const NOW = "2026-11-29T00:00:00.000Z";

export const workspaceWire = (status: string, overrides: Record<string, unknown> = {}) => ({
  workspaceId: "ws_1",
  name: "test",
  ownerUserId: "usr_default",
  status,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

export const runWire = (status: string, overrides: Record<string, unknown> = {}) => ({
  runId: "run_1",
  workspaceId: "ws_1",
  ownerUserId: "usr_default",
  harnessId: "exec",
  mode: "one-shot",
  status,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});
