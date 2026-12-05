import { logFailure } from "@sealant/observability";
import dgram from "node:dgram";

import { Config, Effect, FiberSet, Layer, Redacted, type Scope } from "effect";
import { WebSocket } from "ws";

import type { BoatTunnelConnection } from "../execution/shared.js";
import {
  BoatTunnelCarrier,
  type BoatTunnelCarrierInput,
  type BoatTunnelCarrierOptions,
} from "./service.js";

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
    /**
     * Starts an effect from a socket callback, on the carrier service's services, as a fiber its
     * scope interrupts when it closes.
     */
    readonly fork: (effect: Effect.Effect<void>) => void;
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
    timer = setTimeout(connect, delay);
    delay = Math.min(delay * 2, options.reconnectMaxMs);
  };
  const connect = () => {
    if (done) return;
    options.fork(
      input.connection.pipe(
        Effect.match({
          onSuccess: (material) => open(Redacted.value(material)),
          onFailure: () => {
            // The run's record no longer offers a carrier (held, gone) or could not be read now.
            settle();
            gone += 1;
            if (gone >= options.goneAttempts) return stop();
            return schedule();
          },
        }),
        logFailure("A Boat tunnel carrier's connect failed"),
      ),
    );
  };
  const open = (material: BoatTunnelConnection) => {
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
        timer = setTimeout(connect, options.replacedHoldOffMs);
        return;
      }
      if (gone >= options.goneAttempts) {
        options.log(`Boat tunnel carrier · run ${input.runId}: the agent no longer offers it`);
        return stop();
      }
      schedule();
    });
  };
  udp.connect(input.gateway.port, input.gateway.host, connect);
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
    // fibers the layer's scope interrupts when it closes. A read's failure is the carrier's to
    // answer (`connect`), so each forked effect fails with nothing.
    const runFork = yield* FiberSet.makeRuntime();
    const resolved = {
      ...timings,
      log: (message: string) => {
        runFork(Effect.logInfo(message));
      },
      fork: (effect: Effect.Effect<void>) => {
        runFork(effect);
      },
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
