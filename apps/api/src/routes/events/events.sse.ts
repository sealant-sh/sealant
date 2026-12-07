/**
 * Control-plane events as Server-Sent Events: `GET /v1/events` (the contract is in
 * `@sealant/api-contracts` `core-api/events.ts`).
 *
 * A raw streaming route, like the session output stream: the schema-derived HttpApi cannot express
 * an unbounded `text/event-stream` body. Each stream is one subscription to the process's
 * `ControlPlaneEventBus`, which holds the one database LISTEN every stream shares, and ends with
 * the request: when the client goes away, its subscription goes too.
 *
 * Who may open one is decided as on every other `/v1` route: the gate admits a service key (or
 * nothing, on an open development API), and the stream sends only the events of the owner the
 * caller names, which it must. `resync` goes to every stream.
 *
 * Wire shape per event:   `event: <type>` + `id: <n>` + `data: <event JSON>`
 * Keep-alive:             `: ping` comment every 15 s.
 */
import {
  controlPlaneEventMatches,
  controlPlaneEventsQuerySchema,
  describeRequestIssue,
  RequestRefusedError,
  type ControlPlaneEvent,
} from "@sealant/api-contracts";
import { ControlPlaneEventBus, isInternalControlPlaneBusEvent } from "@sealant/db";
import { linkedToRequest, requestOpened } from "@sealant/observability";
import { Cause, Effect, Exit, type Layer, Result, Schema, Stream } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import {
  actsForAnyOwner,
  admitRawRequest,
  CurrentPrincipal,
} from "../../services/service-principals.js";

const PING_EVERY = "15 seconds";

const encoder = new TextEncoder();

const frame = (id: number, event: ControlPlaneEvent): Uint8Array =>
  encoder.encode(`event: ${event.type}\nid: ${id}\ndata: ${JSON.stringify(event)}\n\n`);

const ping = encoder.encode(": ping\n\n");

const decodeQuery = Schema.decodeUnknownEffect(controlPlaneEventsQuerySchema);

const refused = (message: string) =>
  HttpServerResponse.jsonUnsafe(new RequestRefusedError({ message }), { status: 400 });

export const ControlPlaneEventsRoute: Layer.Layer<
  never,
  never,
  HttpRouter.HttpRouter | ControlPlaneEventBus
> = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const bus = yield* ControlPlaneEventBus;

    yield* router.add("GET", "/v1/events", (request) =>
      Effect.gen(function* () {
        // The gate lets only these through to a route outside the session surface; a stream of
        // every owner's changes is held to them here too.
        const principal = yield* CurrentPrincipal;
        if (!actsForAnyOwner(principal)) {
          return HttpServerResponse.text("Present a service key as a bearer token.", {
            status: 401,
          });
        }

        const params = Object.fromEntries(new URL(request.url, "http://localhost").searchParams);
        const budgetRefusal = yield* admitRawRequest(params["ownerUserId"]);
        if (budgetRefusal !== undefined) return budgetRefusal;

        const decoded = yield* Effect.result(decodeQuery(params));
        if (Result.isFailure(decoded)) {
          return refused(describeRequestIssue("query", decoded.failure.issue));
        }
        const query = decoded.success;

        // The request's span ends once the stream is set up, not when the client goes away; what
        // the stream did is told once, when it ends, by a short trace linked to the request.
        const opened = yield* requestOpened(200);
        const openedAt = Date.now();
        let eventsSent = 0;
        const ended = (exit: Exit.Exit<unknown, unknown>) =>
          Effect.withSpan(Effect.void, "sealant.events.end", {
            attributes: {
              "sealant.events.outcome": Exit.isSuccess(exit)
                ? "ended"
                : Cause.hasInterruptsOnly(exit.cause)
                  ? "client_closed"
                  : "failed",
              "sealant.events.sent": eventsSent,
              "sealant.events.open_ms": Date.now() - openedAt,
            },
            captureStackTrace: false,
          }).pipe(linkedToRequest(opened));

        const events = Stream.unwrap(bus.subscribe).pipe(
          // The control plane's own events (token/node revocation, node replacement) are never sent.
          Stream.filter(
            (event): event is ControlPlaneEvent =>
              !isInternalControlPlaneBusEvent(event) && controlPlaneEventMatches(query, event),
          ),
          Stream.zipWithIndex,
          Stream.map(([event, index]) => frame(index + 1, event)),
          Stream.tap(() =>
            Effect.sync(() => {
              eventsSent += 1;
            }),
          ),
        );
        const pings = Stream.tick(PING_EVERY).pipe(
          Stream.drop(1),
          Stream.map(() => ping),
        );
        const body = Stream.merge(events, pings).pipe(Stream.onExit(ended));

        return HttpServerResponse.stream(body, {
          contentType: "text/event-stream",
          headers: {
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          },
        });
      }),
    );
  }),
);
