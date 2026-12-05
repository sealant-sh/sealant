/**
 * Workspace port forwarding as a WebSocket — `GET /v1/workspaces/:workspaceId/forward?port=N`.
 * `?protocol=udp` opens a connected-UDP forward instead of TCP: one WS binary
 * frame is exactly one datagram, both directions — the daemon conduit is
 * message-framed, so nothing on this path re-chunks.
 *
 * The DATA PLANE for reaching a server that listens inside a workspace (a dev
 * server, a database) from outside it. Authenticates ONCE at the upgrade,
 * opens ONE daemon control connection for the socket's lifetime, opens the
 * daemon's TCP forward to `127.0.0.1:port` INSIDE the workspace — BEFORE the
 * upgrade, so nothing listening is a real HTTP 502, not a WS close code — and
 * pumps raw bytes both ways until either side closes. The payload is never
 * inspected and never recorded: a byte pipe, not evidence.
 *
 * Wire protocol:
 *   server → client   binary frame = bytes from the workspace port
 *   server → client   text frame   = JSON `{"t":"end"}` then close 1000: the workspace side
 *                     closed cleanly, every byte delivered
 *                   | JSON `{"t":"error","message":...}` then close 1011: the forward failed
 *                     (the target reset it, or the connection to the runtime was lost); bytes
 *                     the workspace sent may be missing
 *   client → server   binary frame = bytes to the workspace port
 *   client → server   text frame   = JSON `{"t":"eof"}` — half-close: no more
 *                     outbound bytes, keep reading. WebSocket has no native
 *                     half-close, and TCP protocols that shutdown(WR) need one.
 *
 * Liveness: the server pings every 30 s and terminates a socket that missed a
 * pong. Bytes from the workspace wait while more than 1 MiB is unsent to the
 * client, so a slow client slows the forward instead of growing the API's
 * memory, and one that takes nothing for a minute is terminated
 * (`web-sockets.ts`).
 *
 * Auth: `Authorization: Bearer` on the upgrade (what the SDK sends), else
 * `?token=` (browser WebSocket cannot set headers; older SDKs sent it there).
 * A socket opened on a user access token is closed with 1008 once the token is
 * revoked or expires (`access-token-standing.ts`).
 * Scope: `workspace:exec` — a forward
 * reaches arbitrary in-workspace servers, the same trust as exec. The target
 * host is a CLOSED set: `127.0.0.1` (default) or `docker`, the
 * workspace-scoped dind sidecar's network alias, where inner `docker compose`
 * publishes its ports. Never caller-arbitrary — that would be an
 * in-container SSRF primitive reaching anything the workspace can route to.
 * Registered as a RAW route (HttpApi cannot express an upgrade).
 */
import { NodeHttpServerRequest } from "@effect/platform-node";
import { linkedToRequest, requestOpened } from "@sealant/observability";
import { SealantRuntime, type SealantSession } from "@sealant/workspaces";
import { Cause, Effect, Fiber, Layer, Predicate, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { WebSocketServer } from "ws";

import { admitRawRequest } from "../../services/service-principals.js";
import { lapseMessage, untilTokenLapses } from "../sessions/access-token-standing.js";
import { resolveDaemonTarget } from "../sessions/sessions.module.js";
import { acceptWebSocket, boundedSend, keepAlive, WebSocketLiveness } from "../web-sockets.js";
import { checkForward, type ForwardCheck, type ForwardCheckFailed } from "./forward-checks.js";
import { upgradeHeadOf } from "./forward-upgrade.js";

/** The legacy forward sockets: `ws`'s defaults, as Effect's own upgrade had. */
const forwardSockets = new WebSocketServer({ noServer: true, clientTracking: false });

const STATUS: Record<ForwardCheck, number> = {
  "invalid-target": 400,
  unauthorized: 401,
  forbidden: 403,
  "owner-required": 400,
  "not-a-person": 400,
  "not-found": 404,
  "workspace-unreadable": 404,
  internal: 500,
};

/** The daemon byte channel a forward reads and writes. */
type ForwardChannel = Effect.Success<ReturnType<SealantSession["openForward"]>>["channel"];

/**
 * Why a forward's channel stopped short of the workspace closing it: none for a clean end (the
 * remote's `End` with no error), else what the client is told.
 */
const forwardFailure = (
  close: ForwardChannel["closeCause"],
  target: { readonly host: string; readonly port: number },
): string | undefined => {
  if (close?.kind === "remote") {
    const error = close.end.error ?? "";
    return error === ""
      ? undefined
      : `The connection to ${target.host}:${String(target.port)} inside the workspace failed: ${error}`;
  }
  return "The connection to the workspace runtime was lost.";
};

/**
 * Write a client frame's bytes to the workspace. A frame that arrives after the workspace side
 * closed is dropped (the output pump is ending the socket); a write the connection refuses
 * fails here instead of escaping as a defect. While the connection's outbound buffer is full
 * this waits for it to drain, so the socket is read no faster than the workspace takes bytes.
 */
/** Reading from or writing to the forward's channel failed: the connection was lost or closed. */
class ForwardChannelError extends Schema.TaggedError<ForwardChannelError>()("ForwardChannelError", {
  cause: Schema.Defect(),
}) {}

const toWorkspace = (
  channel: Pick<ForwardChannel, "isOutboundClosed" | "write" | "drained">,
  data: Uint8Array,
): Effect.Effect<void> => {
  if (channel.isOutboundClosed) return Effect.void;
  return Effect.try(() => channel.write(data)).pipe(
    Effect.flatMap((accepted) =>
      accepted
        ? Effect.void
        : Effect.tryPromise({
            try: () => channel.drained(),
            catch: (cause) => new ForwardChannelError({ cause }),
          }),
    ),
    Effect.ignore,
  );
};

const refusal = (failure: ForwardCheckFailed, workspaceId: string) =>
  HttpServerResponse.text(
    failure.check === "workspace-unreadable"
      ? `Workspace not found: ${workspaceId}`
      : failure.message,
    { status: STATUS[failure.check] },
  );

export const WorkspaceForwardRoute = HttpRouter.add(
  "GET",
  "/v1/workspaces/:workspaceId/forward",
  (request) =>
    Effect.gen(function* () {
      const budgetRefusal = yield* admitRawRequest(
        new URL(request.url, "http://localhost").searchParams.get("ownerUserId") ?? undefined,
      );
      if (budgetRefusal !== undefined) return budgetRefusal;

      const params = yield* HttpRouter.params;
      const workspaceId = params["workspaceId"];
      if (workspaceId === undefined) {
        return HttpServerResponse.text("missing workspaceId", { status: 400 });
      }
      const checked = yield* checkForward({
        authorization: request.headers["authorization"],
        url: new URL(request.url, "http://localhost"),
        workspaceId,
      }).pipe(Effect.catch((failure) => Effect.succeed(refusal(failure, workspaceId))));
      if (HttpServerResponse.isHttpServerResponse(checked)) return checked;
      // Checked before anything is dialed: only an upgrade can carry the forward.
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      const head = upgradeHeadOf(incoming);
      if (head === undefined) {
        return HttpServerResponse.text("Open this route as a WebSocket.", {
          status: 426,
          headers: { upgrade: "websocket" },
        });
      }
      const { port, host, protocol } = checked.target;
      const token = checked.principal.token;

      const target = yield* resolveDaemonTarget(workspaceId).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      if (target === undefined) {
        return HttpServerResponse.text("The workspace runtime is not available.", {
          status: 409,
        });
      }

      const runtime = yield* SealantRuntime;

      // Everything below is scoped to this handler fiber: the client closing
      // the socket interrupts it, and unwinding the scope tears down the
      // daemon connection and with it the forward's socket and pumps.
      return yield* Effect.scoped(
        Effect.gen(function* () {
          // The connection carries the forward and nothing reads its events.
          const daemon = yield* runtime
            .connect(target, { muteEvents: true })
            .pipe(Effect.catch(() => Effect.succeed(undefined)));
          if (daemon === undefined) {
            return HttpServerResponse.text("The workspace runtime is not available.", {
              status: 409,
            });
          }
          // Connect INSIDE the workspace before upgrading, like the SSH
          // gateway connects before accepting the channel: a refused connect
          // is an HTTP failure the client can read, not a cryptic WS close.
          const forward = yield* daemon
            .openForward(port, host, protocol)
            .pipe(Effect.catch(() => Effect.succeed(undefined)));
          if (forward === undefined) {
            // For UDP there is no handshake to refuse — a 502 here means the
            // daemon could not bind/resolve, not that nothing listens.
            return HttpServerResponse.text(
              `Nothing accepted the connection to ${host}:${port} inside the workspace.`,
              { status: 502 },
            );
          }

          // Until the socket closes the request's raw socket is the WebSocket's, so this returns
          // only after the scope has closed it.
          const raw = yield* acceptWebSocket(forwardSockets, incoming, head);
          const liveness = yield* WebSocketLiveness;
          yield* keepAlive(raw, liveness.pingEvery);
          const send = boundedSend(raw, liveness);
          const write = (frame: string | Uint8Array | Socket.CloseEvent) =>
            Socket.isCloseEvent(frame)
              ? Effect.sync(() => raw.close(frame.code, frame.reason))
              : send(frame);
          const socket = yield* Socket.fromWebSocket(Effect.succeed(raw));
          // The forward is set up: the request's span ends here, with the connect, the open and
          // the upgrade beneath it. What the socket does afterwards (closing the forward) is a short
          // trace of its own, linked to the request.
          const opened = yield* requestOpened(101);
          yield* Effect.gen(function* () {
            // Workspace → client: drain the channel into binary WS frames.
            // Drain-before-close is load-bearing: `channel.closed` can resolve
            // before the inbound tail is consumed; only iterator completion
            // proves the remote's last bytes were delivered.
            const iterator = forward.channel[Symbol.asyncIterator]();
            const pumpOutput = Effect.gen(function* () {
              const failed = yield* Effect.gen(function* () {
                for (;;) {
                  const next = yield* Effect.tryPromise({
                    try: () => iterator.next(),
                    catch: (cause) => new ForwardChannelError({ cause }),
                  });
                  if (next.done === true) break;
                  yield* write(next.value);
                }
                // The iterator ends on the remote's End and on a lost connection alike.
                return forwardFailure(forward.channel.closeCause, { host, port });
              }).pipe(
                Effect.catchTag("ForwardChannelError", () =>
                  Effect.succeed(forwardFailure(forward.channel.closeCause, { host, port })),
                ),
              );
              if (failed === undefined) {
                yield* write(JSON.stringify({ t: "end" }));
                yield* write(new Socket.CloseEvent(1000, "remote closed"));
                return;
              }
              yield* write(JSON.stringify({ t: "error", message: failed }));
              yield* write(new Socket.CloseEvent(1011, "forward failed"));
            }).pipe(
              Effect.ignore,
              // A defect would leave the client a socket that never closes: it is told and logged.
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logError("workspace forward output stopped", cause).pipe(
                      Effect.andThen(write(new Socket.CloseEvent(1011, "forward failed"))),
                      Effect.ignore,
                    ),
              ),
            );
            const outputFiber = yield* Effect.forkScoped(pumpOutput);

            // Client → workspace: binary = bytes to the port; text = control
            // JSON ({"t":"eof"} half-closes outbound, inbound keeps flowing).
            const { pull } = yield* socket.reader;
            const onFrame = (data: string | Uint8Array): Effect.Effect<void> => {
              if (typeof data !== "string") return toWorkspace(forward.channel, data);
              try {
                const frame: unknown = JSON.parse(data);
                if (Predicate.isObject(frame) && frame["t"] === "eof") {
                  forward.channel.end();
                }
              } catch {
                // Unknown text frame, or the connection under the channel is gone: not fatal.
              }
              return Effect.void;
            };
            // Every close, clean or not, fails the pull, which ends the loop.
            yield* pull.pipe(
              Effect.flatMap((frames) => Effect.forEach(frames, onFrame, { discard: true })),
              Effect.forever,
              Effect.ignore,
            );
            yield* Fiber.interrupt(outputFiber);
            // Clean client close: reap the forward now instead of waiting for
            // the connection teardown to do it.
            yield* daemon.closeForward(forward.channelId).pipe(
              Effect.ignore({
                log: "Debug",
                message: "Closing the forward after a clean client close failed",
              }),
            );
          }).pipe(
            // A token that lapses ends the socket: the close wins the race, and the scope takes
            // the forward with it.
            (relay) =>
              token === undefined
                ? relay
                : Effect.raceFirst(
                    relay,
                    untilTokenLapses(token).pipe(
                      Effect.flatMap((lapse) =>
                        write(new Socket.CloseEvent(1008, lapseMessage(lapse))).pipe(Effect.ignore),
                      ),
                    ),
                  ),
            linkedToRequest(opened),
          );
          return HttpServerResponse.empty();
        }),
      ).pipe(
        Effect.catchTag("SocketNeverOpened", () => Effect.succeed(HttpServerResponse.empty())),
      );
    }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());
