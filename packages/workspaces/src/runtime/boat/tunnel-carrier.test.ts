import dgram from "node:dgram";

import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  ConfigProvider,
  Duration,
  Effect,
  Exit,
  Layer,
  Logger,
  Redacted,
  Schedule,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";
import { afterEach, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import * as BoatTunnelCarrierLayer from "./tunnel-carrier/layer.js";
import { BoatTunnelCarrier } from "./tunnel-carrier/service.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/**
 * The agent's `/sealant/tunnel`, as far as sealant can tell: a WebSocket that checks the bearer.
 */
const startAgent = async (options: { readonly refuse?: number } = {}) => {
  const sockets: WebSocket[] = [];
  const received: Buffer[] = [];
  const headers: Record<string, string | string[] | undefined>[] = [];
  let refuse = options.refuse;
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: (info, done) => {
      headers.push(info.req.headers);
      if (refuse !== undefined) return done(false, refuse);
      done(info.req.headers.authorization === "Bearer relay-token");
    },
  });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  server.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (data: Buffer) => received.push(Buffer.from(data)));
  });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server is not on TCP");
  return {
    url: `ws://127.0.0.1:${String(address.port)}/sealant/tunnel`,
    sockets,
    received,
    headers,
    refuseWith: (status: number | undefined) => {
      refuse = status;
    },
  };
};

/** The gateway's published WireGuard port. */
const startGateway = async () => {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const received: { data: Buffer; port: number }[] = [];
  socket.on("message", (data, remote) => received.push({ data, port: remote.port }));
  cleanups.push(() => new Promise<void>((resolve) => socket.close(() => resolve())));
  return { socket, port: socket.address().port, received };
};

/** The carrier over its tuning, as a test gives it: reconnects fast, gives up after `goneAttempts`. */
const carrierLayer = (goneAttempts = 3, replacedHoldOffMs = 400, pingIntervalMs = 20_000) =>
  BoatTunnelCarrierLayer.layer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          SEALANT_BOAT_TUNNEL_RECONNECT_MIN_MS: 20,
          SEALANT_BOAT_TUNNEL_RECONNECT_MAX_MS: 40,
          SEALANT_BOAT_TUNNEL_GONE_ATTEMPTS: goneAttempts,
          SEALANT_BOAT_TUNNEL_REPLACED_HOLD_OFF_MS: replacedHoldOffMs,
          SEALANT_BOAT_TUNNEL_PING_INTERVAL_MS: pingIntervalMs,
        }),
      ),
    ),
  );
const connection = (url: string) =>
  Effect.succeed(
    Redacted.make({
      url,
      headers: { Authorization: "Bearer relay-token", Cookie: "_port_auth=c" },
    }),
  );

/** Waits, on the real clock, until `predicate` holds. */
const until = (predicate: () => boolean) => Effect.promise(() => waitFor(predicate));
/** Waits, on the real clock, until `check` answers true. */
const untilEffect = <R>(check: Effect.Effect<boolean, never, R>) =>
  check.pipe(
    Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("5 seconds"),
    Effect.orDie,
  );
const pause = (ms: number) => Effect.sleep(Duration.millis(ms));
/** Waits on the real clock, for a test that runs on the test clock. */
const realPause = (ms: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

const ensure = (runId: string, url: string, port: number) =>
  Effect.flatMap(BoatTunnelCarrier, (carrier) =>
    carrier.ensure({
      runId,
      connection: connection(url),
      gateway: { host: "127.0.0.1", port },
    }),
  );
const attached = (runId: string) => Effect.flatMap(BoatTunnelCarrier, (c) => c.attached(runId));
const settled = (runId: string) => Effect.flatMap(BoatTunnelCarrier, (c) => c.settled(runId));

describe("Boat tunnel carrier", () => {
  it.live(
    "relays each WireGuard datagram between the agent's WebSocket and the gateway's port",
    () =>
      Effect.gen(function* () {
        const agent = yield* Effect.promise(() => startAgent());
        const gateway = yield* Effect.promise(() => startGateway());
        yield* ensure("run-1", agent.url, gateway.port);
        yield* until(() => agent.sockets.length === 1);
        expect(agent.headers[0]?.cookie).toBe("_port_auth=c");
        // The agent accepts the connection before the carrier's own `open` has run: attached is
        // waited for, not read straight after the accept.
        yield* untilEffect(attached("run-1"));
        // The VM's handshake initiation, as the agent frames it: one datagram at the gateway.
        agent.sockets[0]?.send(Buffer.from("initiation"), { binary: true });
        yield* until(() => gateway.received.length === 1);
        expect(gateway.received[0]?.data.toString()).toBe("initiation");
        // The gateway's response goes back to the carrier's own UDP port, and on to the agent.
        const carrierPort = gateway.received[0]?.port ?? 0;
        gateway.socket.send(Buffer.from("response"), carrierPort, "127.0.0.1");
        yield* until(() => agent.received.length === 1);
        expect(agent.received[0]?.toString()).toBe("response");
        // Text frames are not datagrams.
        agent.sockets[0]?.send("not-a-datagram");
        yield* pause(100);
        expect(gateway.received).toHaveLength(1);
        // A second ensure for a carried run is a no-op: one connection per run.
        yield* ensure("run-1", agent.url, gateway.port);
        yield* pause(100);
        expect(agent.sockets).toHaveLength(1);
        // Only the run's own gateway: a datagram from any other port is not the gateway, and is
        // dropped.
        const other = dgram.createSocket("udp4");
        yield* Effect.promise(
          () => new Promise<void>((resolve) => other.bind(0, "127.0.0.1", resolve)),
        );
        other.send(Buffer.from("not-the-gateway"), carrierPort, "127.0.0.1");
        yield* pause(150);
        other.close();
        expect(agent.received.map(String)).toEqual(["response"]);
        // The run's gateway moved: the carrier is replaced, and relays to the new port only.
        const moved = yield* Effect.promise(() => startGateway());
        yield* ensure("run-1", agent.url, moved.port);
        yield* until(() => agent.sockets.length === 2);
        yield* until(() => agent.sockets[1]?.readyState === 1);
        agent.sockets[1]?.send(Buffer.from("after-move"), { binary: true });
        yield* until(() => moved.received.length === 1);
        expect(gateway.received).toHaveLength(1);
      }).pipe(Effect.provide(carrierLayer())),
  );

  it.live(
    "reopens a dropped carrier, holds off when another replaced it, and stops when the agent no longer offers it",
    () =>
      Effect.gen(function* () {
        const agent = yield* Effect.promise(() => startAgent());
        const gateway = yield* Effect.promise(() => startGateway());
        yield* ensure("run-1", agent.url, gateway.port);
        yield* until(() => agent.sockets.length === 1);
        // A dropped connection (the hosted proxy, a restart of the agent): reopened.
        agent.sockets[0]?.terminate();
        yield* until(() => agent.sockets.length === 2);
        // Replaced by a newer carrier (1012): it does not reconnect at once, and an `ensure`
        // meanwhile (the next reconcile pass) does not restart it either. After its hold-off it
        // tries again.
        agent.sockets[1]?.close(1012);
        yield* pause(200);
        yield* ensure("run-1", agent.url, gateway.port);
        expect(agent.sockets).toHaveLength(2);
        expect(yield* attached("run-1")).toBe(false);
        yield* until(() => agent.sockets.length === 3);
        // The run's agent refuses it as gone (404, 409): after the configured attempts, it stops.
        agent.refuseWith(409);
        agent.sockets[2]?.terminate();
        yield* until(() => agent.headers.length === 3 + 3);
        yield* pause(200);
        expect(agent.headers).toHaveLength(6);
        // Released: closed on demand.
        agent.refuseWith(undefined);
        yield* ensure("run-2", agent.url, gateway.port);
        yield* until(() => agent.sockets.length === 4);
        yield* Effect.flatMap(BoatTunnelCarrier, (c) => c.release("run-2"));
        yield* until(() => agent.sockets[3]?.readyState === 3);
        expect(yield* attached("run-2")).toBe(false);
      }).pipe(Effect.provide(carrierLayer(3))),
  );

  // On the test clock: the hold-off passes only when the test moves the clock past it.
  it.effect(
    "settles on its first attempt, and neither restarts nor waits on a carrier holding off after a 1012",
    () =>
      Effect.gen(function* () {
        const agent = yield* Effect.promise(() => startAgent());
        const gateway = yield* Effect.promise(() => startGateway());
        // No carrier: nothing to wait for.
        yield* settled("run-0");
        // Attached: settled once the upgrade is answered.
        yield* ensure("run-1", agent.url, gateway.port);
        yield* settled("run-1");
        expect(yield* attached("run-1")).toBe(true);
        // Replaced by another worker's carrier: it holds off. A worker start's pass (ensure, then
        // settled) neither opens another upgrade nor waits out the hold-off.
        yield* until(() => agent.sockets.length === 1);
        agent.sockets[0]?.close(1012);
        yield* until(() => agent.sockets[0]?.readyState === 3);
        yield* realPause(50);
        yield* ensure("run-1", agent.url, gateway.port);
        yield* settled("run-1");
        yield* TestClock.adjust(Duration.minutes(4));
        yield* realPause(200);
        expect(agent.headers).toHaveLength(1);
        // After its hold-off it tries again, on its own.
        yield* TestClock.adjust(Duration.minutes(1));
        yield* until(() => agent.headers.length === 2);
        // Refused: settled too, whatever the answer.
        agent.refuseWith(409);
        yield* ensure("run-2", agent.url, gateway.port);
        yield* settled("run-2");
        expect(yield* attached("run-2")).toBe(false);
      }).pipe(Effect.provide(carrierLayer(3, 300_000))),
  );

  it.live("logs a keepalive ping that throws, drops the socket and reconnects", () => {
    const errors: { message: unknown; cause: Cause.Cause<unknown> }[] = [];
    const capture = Logger.make(({ logLevel, message, cause }) => {
      if (logLevel === "Error") errors.push({ message, cause });
    });
    const ping = vi.spyOn(WebSocket.prototype, "ping").mockImplementationOnce(() => {
      throw new Error("ping broke");
    });
    cleanups.push(() => ping.mockRestore());
    return Effect.gen(function* () {
      const agent = yield* Effect.promise(() => startAgent());
      const gateway = yield* Effect.promise(() => startGateway());
      yield* ensure("run-1", agent.url, gateway.port);
      yield* until(() => agent.sockets.length === 1);
      // The first ping throws: the carrier drops that socket and opens another.
      yield* until(() => agent.sockets[0]?.readyState === 3);
      yield* until(() => agent.sockets.length === 2);
      yield* untilEffect(attached("run-1"));
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).toEqual([
        "Boat tunnel carrier · run run-1: keepalive failed; reconnecting",
      ]);
      expect(Cause.pretty(errors[0]?.cause ?? Cause.empty)).toContain("ping broke");
    }).pipe(Effect.provide(carrierLayer(3, 400, 50).pipe(Layer.provide(Logger.layer([capture])))));
  });

  it.live("closes every carrier with its layer", () =>
    Effect.gen(function* () {
      const agent = yield* Effect.promise(() => startAgent());
      const gateway = yield* Effect.promise(() => startGateway());
      const scope = yield* Scope.make();
      const carrier = yield* Layer.buildWithScope(BoatTunnelCarrierLayer.layer, scope);
      yield* ensure("run-1", agent.url, gateway.port).pipe(Effect.provideContext(carrier));
      yield* until(() => agent.sockets.length === 1);
      yield* Scope.close(scope, Exit.void);
      yield* until(() => agent.sockets[0]?.readyState === 3);
    }),
  );
});
