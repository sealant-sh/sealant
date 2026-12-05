/**
 * sealant's end of a Boat resource tunnel carried over HTTPS. The VM's WireGuard sends its
 * datagrams to the agent's loopback relay, and the agent puts each one in a binary frame on
 * `/sealant/tunnel`. This end opens that WebSocket through Boat's hosted endpoint, the same
 * outbound HTTPS sealant uses for every agent route, and relays each frame to the gateway's
 * WireGuard port on this host, and each of the gateway's datagrams back. Neither the VM nor the
 * gateway's host takes an inbound connection, as with a MicroVM.
 *
 * WireGuard is the authority on both ends: a lost frame is a lost datagram, which it retransmits,
 * and a dropped carrier is reopened while WireGuard re-handshakes on its keepalive. A carrier that
 * cannot keep up drops, as UDP would, and never buffers.
 */
import dgram from "node:dgram";

import { Config, Context, Effect, FiberSet, Layer, Redacted, type Scope } from "effect";
import { WebSocket } from "ws";

import type { EffectRunner } from "../../effect-runner.js";
import type { BoatTunnelConnection } from "./execution/shared.js";

/** What one run's carrier connects: the agent (fresh material per connect) and the gateway. */
export interface BoatTunnelCarrierInput<E = never> {
  readonly runId: string;
  /**
   * Read again for every (re)connect, so each one carries Boat's hosted cookie as it stands. A
   * read that fails is a failed attempt: the carrier logs it and tries again.
   */
  readonly connection: Effect.Effect<Redacted.Redacted<BoatTunnelConnection>, E>;
  /** The gateway's published WireGuard port, as this worker reaches it. */
  readonly gateway: { readonly host: string; readonly port: number };
}

export class BoatTunnelCarrier extends Context.Service<
  BoatTunnelCarrier,
  {
    /** Keep a carrier open for the run; a no-op while one is. Never fails: it reconnects itself. */
    readonly ensure: <E>(input: BoatTunnelCarrierInput<E>) => Effect.Effect<void>;
    /** Close the run's carrier, if any: the run is held or gone. */
    readonly release: (runId: string) => Effect.Effect<void>;
    /** Whether the run's carrier is connected to the agent now. */
    readonly attached: (runId: string) => Effect.Effect<boolean>;
    /**
     * Completes once the run's carrier has made its first attempt to connect, attached or not: at
     * once for a run with no carrier, or one that already tried (one holding off included). A
     * caller that opens many carriers waits on it to bound how many upgrades are in flight.
     */
    readonly settled: (runId: string) => Effect.Effect<void>;
  }
>()("@sealant/workspaces/boat/BoatTunnelCarrier") {}

export interface BoatTunnelCarrierOptions {
  readonly reconnectMinMs: number;
  readonly reconnectMaxMs: number;
  readonly pingIntervalMs: number;
  /**
   * Refusals in a row that say the run is gone (401, 403, 404, 409, 410), after which the carrier
   * stops until the next `ensure`. A transient one (a 5xx, a reset) is retried without limit.
   */
  readonly goneAttempts: number;
  /**
   * How long a carrier the agent replaced with a newer one (1012) waits before it tries again. It
   * stays registered meanwhile, so `ensure` does not restart it: two workers that each think they
   * own a run do not keep displacing each other, and one that does own it gets it back.
   */
  readonly replacedHoldOffMs: number;
}

/** The carrier's timings, with production defaults; tests shorten them through a `ConfigProvider`. */
export const BoatTunnelCarrierConfig: Config.Config<BoatTunnelCarrierOptions> = Config.all({
  reconnectMinMs: Config.Int("SEALANT_BOAT_TUNNEL_RECONNECT_MIN_MS").pipe(Config.withDefault(500)),
  reconnectMaxMs: Config.Int("SEALANT_BOAT_TUNNEL_RECONNECT_MAX_MS").pipe(
    Config.withDefault(30_000),
  ),
  pingIntervalMs: Config.Int("SEALANT_BOAT_TUNNEL_PING_INTERVAL_MS").pipe(
    Config.withDefault(20_000),
  ),
  goneAttempts: Config.Int("SEALANT_BOAT_TUNNEL_GONE_ATTEMPTS").pipe(Config.withDefault(5)),
  replacedHoldOffMs: Config.Int("SEALANT_BOAT_TUNNEL_REPLACED_HOLD_OFF_MS").pipe(
    Config.withDefault(300_000),
  ),
});

const MAX_DATAGRAM_BYTES = 65_535;
const BACKLOG_BYTES = 1024 * 1024;
const GONE_STATUSES = new Set([401, 403, 404, 409, 410]);
/** The agent closes a carrier another one replaced with 1012: that one owns the run now. */
const REPLACED = 1012;

interface Carrier {
  /** The gateway port it relays to: a carrier only ever bridges its own run's gateway. */
  readonly gateway: BoatTunnelCarrierInput["gateway"];
  readonly attached: () => boolean;
  /** Resolves when its first connection attempt ends, or it stops. Never rejects. */
  readonly settled: Promise<void>;
  readonly stop: () => void;
}

const startCarrier = <E>(
  input: BoatTunnelCarrierInput<E>,
  options: BoatTunnelCarrierOptions & {
    readonly log: (message: string) => void;
    /** Runs a run's connection read on the carrier service's services, within its scope. */
    readonly run: EffectRunner;
  },
  stopped: () => void,
): Carrier => {
  let done = false;
  let socket: WebSocket | null = null;
  let delay = options.reconnectMinMs;
  let gone = 0;
  let timer: NodeJS.Timeout | undefined;
  const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
  // Connected to the run's own gateway port: the kernel hands it that peer's datagrams only.
  const udp = dgram.createSocket("udp4");
  udp.on("error", () => {});
  udp.on("message", (datagram) => {
    if (socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < BACKLOG_BYTES)
      socket.send(datagram, { binary: true });
  });
  const stop = () => {
    if (done) return;
    done = true;
    settle();
    clearTimeout(timer);
    socket?.close(1000);
    socket = null;
    try {
      udp.close();
    } catch {
      // Never connected.
    }
    stopped();
  };
  const schedule = () => {
    if (done) return;
    timer = setTimeout(() => void connect(), delay);
    delay = Math.min(delay * 2, options.reconnectMaxMs);
  };
  const connect = async () => {
    if (done) return;
    let material: BoatTunnelConnection;
    try {
      material = Redacted.value(await options.run(input.connection));
    } catch {
      // The run's record no longer offers a carrier (held, gone) or could not be read now.
      settle();
      gone += 1;
      if (gone >= options.goneAttempts) return stop();
      return schedule();
    }
    if (done) return;
    const ws = new WebSocket(material.url, { headers: material.headers, perMessageDeflate: false });
    socket = ws;
    let replaced = false;
    const ping = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, options.pingIntervalMs);
    ws.on("open", () => {
      settle();
      delay = options.reconnectMinMs;
      gone = 0;
      options.log(`Boat tunnel carrier · run ${input.runId}: attached`);
    });
    ws.on("message", (data, isBinary) => {
      if (!isBinary) return;
      const datagram = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data);
      if (datagram.length <= MAX_DATAGRAM_BYTES) udp.send(datagram);
    });
    ws.on("unexpected-response", (request, response) => {
      if (GONE_STATUSES.has(response.statusCode ?? 0)) gone += 1;
      response.resume();
      request.destroy();
      ws.terminate();
    });
    ws.on("error", () => {});
    ws.on("close", (code) => {
      settle();
      clearInterval(ping);
      if (socket === ws) socket = null;
      if (code === REPLACED) replaced = true;
      if (done) return;
      if (replaced) {
        options.log(
          `Boat tunnel carrier · run ${input.runId}: replaced by another carrier; trying again in ${String(Math.round(options.replacedHoldOffMs / 1000))} s`,
        );
        delay = options.reconnectMinMs;
        timer = setTimeout(() => void connect(), options.replacedHoldOffMs);
        return;
      }
      if (gone >= options.goneAttempts) {
        options.log(`Boat tunnel carrier · run ${input.runId}: the agent no longer offers it`);
        return stop();
      }
      schedule();
    });
  };
  udp.connect(input.gateway.port, input.gateway.host, () => void connect());
  return {
    gateway: input.gateway,
    attached: () => socket?.readyState === WebSocket.OPEN,
    settled,
    stop,
  };
};

/** The live carrier: one per run in this process, closed with the layer. */
const make: Effect.Effect<BoatTunnelCarrier["Service"], Config.ConfigError, Scope.Scope> =
  Effect.gen(function* () {
    const timings = yield* BoatTunnelCarrierConfig;
    // The carriers' socket callbacks log and read on the context the layer was built in, as
    // fibers the layer's scope interrupts when it closes.
    const fork = yield* FiberSet.makeRuntime();
    const run = yield* FiberSet.makeRuntimePromise();
    const resolved = {
      ...timings,
      log: (message: string) => {
        fork(Effect.logInfo(message));
      },
      run,
    };
    const carriers = new Map<string, Carrier>();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        // A stopped carrier deletes itself; a Map tolerates that while it is iterated.
        for (const carrier of carriers.values()) carrier.stop();
        carriers.clear();
      }),
    );
    // A map lookup each, made on every pass over every run: no span of their own.
    const ensure = <E>(input: BoatTunnelCarrierInput<E>) =>
      Effect.sync(() => {
        const existing = carriers.get(input.runId);
        if (
          existing !== undefined &&
          existing.gateway.host === input.gateway.host &&
          existing.gateway.port === input.gateway.port
        )
          return;
        // The run's gateway moved (a new port): the old carrier must not relay to it any more.
        existing?.stop();
        const carrier = startCarrier(input, resolved, () => {
          if (carriers.get(input.runId) === carrier) carriers.delete(input.runId);
        });
        carriers.set(input.runId, carrier);
      });
    const release = (runId: string) => Effect.sync(() => carriers.get(runId)?.stop());
    const attached = (runId: string) => Effect.sync(() => carriers.get(runId)?.attached() ?? false);
    const settled = (runId: string) =>
      Effect.promise(() => carriers.get(runId)?.settled ?? Promise.resolve());
    return BoatTunnelCarrier.of({ ensure, release, attached, settled });
  });

export const layer: Layer.Layer<BoatTunnelCarrier, Config.ConfigError> = Layer.effect(
  BoatTunnelCarrier,
  make,
);
