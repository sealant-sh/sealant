/**
 * Live session output as Server-Sent Events — `GET /v1/sessions/:sessionId/output/stream`.
 *
 * Registered as a RAW streaming route (the schema-derived HttpApi cannot express an unbounded
 * `text/event-stream` body).
 *
 * Wire shape per chunk:   `event: output` + `id: <sequence>` + `data: <base64>`
 * Output that is gone:    `event: skipped` + `data: {"from":"n","to":"m"}` (sequences n..m-1 in
 *                         the stream's numbering: rotated out of the daemon's journal, lost from
 *                         the run's record, or whose bytes the run's output budget withheld)
 * Terminal event:         `event: end` + `data: {"status":...,"exitCode":...,"exitSignal":...}`
 * Keep-alive:             `: ping` comment every 15 s.
 *
 * `end` is sent once the session has exited or failed, and is the only sign that it did. A body
 * that stops without it was cut (the daemon or the store could not be read, a restart or deploy,
 * a proxy), and the session may still be running.
 *
 * The cursor picks the numbering (`session-output.ts`), and a reconnecting client passes the last
 * id it received + 1 in the same parameter, or sends `Last-Event-ID` (an `EventSource` does), which
 * takes precedence:
 *
 * - `?fromSequence=` counts sealantd's session output journal, as the attach socket's `from` does.
 *   Output is read from the daemon's journal itself, and from the run's record only for a cursor
 *   older than the journal's retained 32 MiB, or once the daemon no longer has the session.
 * - `?from=` (the default, from 0) counts the run's telemetry record, as `outputHighWater` and the
 *   output range endpoint do. The bytes come from the record, read when the daemon's journal says
 *   there is output the record does not show yet.
 *
 * Scope: `session:read`. A stream opened on a user access token ends once the token is revoked or
 * expires (`access-token-standing.ts`), with `event: error` and `data: {"message":...}` and no
 * `end`; reconnecting with it is then refused.
 */
import {
  AccessTokenRepo,
  DatabaseTransaction,
  ControlPlaneEventBus,
  RunRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceSessionRepo,
} from "@sealant/db";
import { linkedToRequest, observeCause, requestOpened } from "@sealant/observability";
import { TelemetryQuery } from "@sealant/telemetry";
import { SealantRuntime } from "@sealant/workspaces";
import { captureServices } from "@sealant/workspaces";
import { Cause, Effect, Exit, Layer, References, Stream, Tracer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import type { ApiEnv } from "../../config/service.js";
import { lapseMessage, untilTokenLapses, type TokenLapse } from "./access-token-standing.js";
import {
  connectToSessionDaemon,
  journalOutput,
  recordedOutput,
  type SessionOutputItem,
} from "./session-output.js";
import { admitSessionRoute, parseCursor } from "./session-route.js";

const PING_EVERY = "15 seconds";

const encoder = new TextEncoder();

/** The SSE body of an item; the journal's `ready` is the attach socket's alone, and sends none. */
const sseText = (item: SessionOutputItem): string => {
  switch (item.kind) {
    case "ready":
      return "";
    case "output":
      return `event: output\nid: ${item.sequence}\ndata: ${Buffer.from(item.data).toString("base64")}\n\n`;
    case "skipped":
      return `event: skipped\ndata: ${JSON.stringify({ from: item.from.toString(), to: item.to.toString() })}\n\n`;
    case "end":
      return `event: end\ndata: ${JSON.stringify(item.ended)}\n\n`;
  }
};

const sseFrame = (item: SessionOutputItem): Uint8Array => encoder.encode(sseText(item));

const ssePing = encoder.encode(": ping\n\n");

const sseLapse = (lapse: TokenLapse): Uint8Array =>
  encoder.encode(`event: error\ndata: ${JSON.stringify({ message: lapseMessage(lapse) })}\n\n`);

export const SessionOutputStreamRoute = HttpRouter.add(
  "GET",
  "/v1/sessions/:sessionId/output/stream",
  (request) =>
    Effect.gen(function* () {
      const admission = yield* admitSessionRoute(request, "session:read");
      if (admission.kind === "refused") return admission.response;
      const { session, principal, url } = admission;

      const journal = url.searchParams.has("fromSequence");
      const cursorParam = journal ? "fromSequence" : "from";
      if (journal && url.searchParams.has("from")) {
        return HttpServerResponse.text("Pass one of from and fromSequence.", { status: 400 });
      }
      const requested = parseCursor(url.searchParams.get(cursorParam));
      const lastEventId = parseCursor(request.headers["last-event-id"]);
      if (requested === null || lastEventId === null) {
        return HttpServerResponse.text(
          `${cursorParam} and Last-Event-ID must be decimal integers.`,
          { status: 400 },
        );
      }
      const from = lastEventId === undefined ? (requested ?? 0n) : lastEventId + 1n;

      // The response body is pulled after this handler returns, outside the request's Effect
      // context — capture the context now and provide it into the stream.
      const context = yield* captureServices<
        | AccessTokenRepo
        | ApiEnv
        | DatabaseTransaction
        | ControlPlaneEventBus
        | TelemetryQuery
        | SealantRuntime
        | RunRepo
        | WorkspaceCaptureDrainRepo
        | WorkspaceRepo
        | WorkspaceRuntimeInstanceRepo
        | WorkspaceSessionRepo
      >();
      // The request's trace ends once the stream is set up: its span ends here, with the auth and
      // session reads beneath it, not when the client goes away. The reads and daemon calls that
      // follow run for as long as the session does, so they make no spans; what the stream did is
      // told once, when it ends, by a short trace of its own linked to the request (frames sent
      // count pings and the end event too).
      const opened = yield* requestOpened(200);
      const openedAt = Date.now();
      let framesSent = 0;
      let lapsed = false;
      const endOutput = (exit: Exit.Exit<unknown, unknown>) =>
        Effect.withSpan(Effect.void, "sealant.session.end_output", {
          attributes: {
            "sealant.session_id": session.id,
            "sealant.output.cursor": cursorParam,
            "sealant.output.outcome": lapsed
              ? "token_lapsed"
              : Exit.isSuccess(exit)
                ? "settled"
                : Cause.hasInterruptsOnly(exit.cause)
                  ? "client_closed"
                  : "failed",
            "sealant.output.frames_sent": framesSent,
            "sealant.output.open_ms": Date.now() - openedAt,
          },
          captureStackTrace: false,
        }).pipe(linkedToRequest(opened));

      const output = Stream.unwrap(
        Effect.map(connectToSessionDaemon(session), (daemon) =>
          journal ? journalOutput(session, from, daemon) : recordedOutput(session, from, daemon),
        ),
      ).pipe(
        Stream.filter((item) => item.kind !== "ready"),
        Stream.map(sseFrame),
        Stream.provideService(References.TracerEnabled, false),
        Stream.provideService(Tracer.DisablePropagation, true),
      );
      const pings = Stream.tick(PING_EVERY).pipe(
        Stream.drop(1),
        Stream.map(() => ssePing),
      );
      const served = Stream.merge(output, pings, { haltStrategy: "left" });
      // A token that lapses ends the body: its error frame, then nothing more.
      const body = (
        principal.token === undefined
          ? served
          : Stream.merge(
              served,
              Stream.fromEffect(untilTokenLapses(principal.token)).pipe(
                Stream.map((lapse) => {
                  lapsed = true;
                  return sseLapse(lapse);
                }),
              ),
              { haltStrategy: "either" },
            )
      ).pipe(
        Stream.tap(() =>
          Effect.sync(() => {
            framesSent += 1;
          }),
        ),
        Stream.onExit(endOutput),
        Stream.provideContext(context),
        // A failed read ends the body without `end`, so the client reconnects instead of taking
        // the session for exited. It is said here, since the client hears only a cut; the
        // client going away is not a failure.
        Stream.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Stream.empty
            : Stream.fromEffectDrain(
                Effect.logWarning("session output stream was cut", observeCause(cause)).pipe(
                  Effect.annotateLogs({ sessionId: session.id }),
                ),
              ),
        ),
      );

      return HttpServerResponse.stream(body, {
        contentType: "text/event-stream",
        headers: {
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        },
      });
    }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());
