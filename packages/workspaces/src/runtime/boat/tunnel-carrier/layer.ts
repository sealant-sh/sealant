import dgram from "node:dgram";

import { logFailure, servicesOf } from "@sealant/observability";
import {
  Cause,
  Config,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberMap,
  Layer,
  Redacted,
  Result,
  type Scope,
} from "effect";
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

/** What a connection ends with when the carrier drops it itself, as `ws` reports a terminate. */
const ABNORMAL = 1006;

/** One run's carrier, as `ensure`, `attached` and `settled` see it while its fiber runs. */
interface Carrier {
  /** The gateway port it relays to: a carrier only ever bridges its own run's gateway. */
  readonly gateway: BoatTunnelCarrierInput["gateway"];
  readonly attached: () => boolean;
  /** Done when its first connection attempt ends, or it stops. */
  readonly settled: Deferred.Deferred<void>;
}

/** What a carrier's fiber shares with its {@link Carrier}: the open socket, and its first settle. */
interface CarrierState {
  socket: WebSocket | null;
  readonly settled: Deferred.Deferred<void>;
}

/** What one connection to the agent ended with. */
interface Closed {
  readonly code: number;
}

/**
 * One run's carrier, for as long as it runs: a UDP socket connected to the run's gateway, and a
 * WebSocket to the agent opened again after each drop. Reconnects back off from `reconnectMinMs`
 * to `reconnectMaxMs`, a carrier the agent replaced (1012) holds off for `replacedHoldOffMs`, and
 * `goneAttempts` refusals in a row that say the run is gone end it. Interrupting it closes both
 * sockets.
 */
const runCarrier = <E>(
  input: BoatTunnelCarrierInput<E>,
  options: BoatTunnelCarrierOptions,
  carrier: CarrierState,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const settle = () => {
      Deferred.doneUnsafe(carrier.settled, Exit.void);
    };
    let delay = options.reconnectMinMs;
    let gone = 0;
    /** Waits out the current backoff, then doubles it up to the cap. */
    const backOff = Effect.suspend(() => {
      const wait = delay;
      delay = Math.min(delay * 2, options.reconnectMaxMs);
      return Effect.sleep(Duration.millis(wait));
    });

    // Connected to the run's own gateway port: the kernel hands it that peer's datagrams only.
    const udp = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const socket = dgram.createSocket("udp4");
        socket.on("error", () => {});
        socket.on("message", (datagram) => {
          const ws = carrier.socket;
          if (ws?.readyState === WebSocket.OPEN && ws.bufferedAmount < BACKLOG_BYTES)
            ws.send(datagram, { binary: true });
        });
        return socket;
      }),
      (socket) =>
        Effect.sync(() => {
          try {
            socket.close();
          } catch {
            // Already closed.
          }
        }),
    );
    yield* Effect.callback<void>((resume) => {
      udp.connect(input.gateway.port, input.gateway.host, () => resume(Effect.void));
    });

    /** One connection to the agent, from its upgrade until it closes. */
    const connectOnce = (material: BoatTunnelConnection): Effect.Effect<Closed> =>
      Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* Deferred.make<void>();
          const closed = yield* Deferred.make<Closed>();
          const ws = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const socket = new WebSocket(material.url, {
                headers: material.headers,
                perMessageDeflate: false,
              });
              socket.on("open", () => {
                settle();
                delay = options.reconnectMinMs;
                gone = 0;
                Deferred.doneUnsafe(opened, Exit.void);
              });
              socket.on("message", (data, isBinary) => {
                if (!isBinary) return;
                const datagram = Array.isArray(data)
                  ? Buffer.concat(data)
                  : Buffer.isBuffer(data)
                    ? data
                    : Buffer.from(data);
                if (datagram.length <= MAX_DATAGRAM_BYTES) udp.send(datagram);
              });
              socket.on("unexpected-response", (request, response) => {
                if (GONE_STATUSES.has(response.statusCode ?? 0)) gone += 1;
                response.resume();
                request.destroy();
                socket.terminate();
              });
              socket.on("error", () => {});
              socket.on("close", (code) => {
                Deferred.doneUnsafe(closed, Exit.succeed({ code }));
              });
              carrier.socket = socket;
              return socket;
            }),
            (socket) =>
              Effect.sync(() => {
                if (carrier.socket === socket) carrier.socket = null;
                socket.close(1000);
              }),
          );
          // Once attached: logged, and kept alive with a ping every interval until it closes. A
          // keepalive that fails or dies is logged and drops the socket, so this connection ends
          // and the carrier reconnects instead of waiting on a socket nothing keeps alive.
          yield* Deferred.await(opened).pipe(
            Effect.andThen(Effect.logInfo(`Boat tunnel carrier · run ${input.runId}: attached`)),
            Effect.andThen(
              Effect.sleep(Duration.millis(options.pingIntervalMs)).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    if (ws.readyState === WebSocket.OPEN) ws.ping();
                  }),
                ),
                Effect.forever,
              ),
            ),
            logFailure(`Boat tunnel carrier · run ${input.runId}: keepalive failed; reconnecting`),
            Effect.onError((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.sync(() => {
                    ws.terminate();
                    Deferred.doneUnsafe(closed, Exit.succeed({ code: ABNORMAL }));
                  }),
            ),
            Effect.forkScoped,
          );
          return yield* Deferred.await(closed);
        }),
      );

    for (;;) {
      // Read again for every attempt, so each carries Boat's hosted cookie as it stands.
      const material = yield* Effect.result(input.connection);
      if (Result.isFailure(material)) {
        // The run's record no longer offers a carrier (held, gone) or could not be read now.
        settle();
        gone += 1;
        if (gone >= options.goneAttempts) return;
        yield* backOff;
        continue;
      }
      const { code } = yield* connectOnce(Redacted.value(material.success));
      settle();
      if (code === REPLACED) {
        yield* Effect.logInfo(
          `Boat tunnel carrier · run ${input.runId}: replaced by another carrier; trying again in ${String(Math.round(options.replacedHoldOffMs / 1000))} s`,
        );
        delay = options.reconnectMinMs;
        yield* Effect.sleep(Duration.millis(options.replacedHoldOffMs));
        continue;
      }
      if (gone >= options.goneAttempts) {
        yield* Effect.logInfo(
          `Boat tunnel carrier · run ${input.runId}: the agent no longer offers it`,
        );
        return;
      }
      yield* backOff;
    }
  });

/** The live carrier: one per run in this process, closed with the layer. */
const make: Effect.Effect<BoatTunnelCarrier["Service"], Config.ConfigError, Scope.Scope> =
  Effect.gen(function* () {
    const options = yield* BoatTunnelCarrierConfig;
    // One fiber per run, keyed by its id: starting a run's carrier interrupts the one it replaces,
    // and the layer's scope interrupts them all. They run on the layer's services, without the
    // scope or span of the fiber that built it or of the pass that calls `ensure`.
    const fibers = yield* FiberMap.make<string>();
    const runFork = yield* FiberMap.runtime(fibers)().pipe(
      Effect.updateContext((context: Context.Context<never>) => servicesOf(context)),
    );
    const carriers = new Map<string, Carrier>();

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
        // Forking under the same key interrupts it.
        const state: CarrierState = { socket: null, settled: Deferred.makeUnsafe<void>() };
        const carrier: Carrier = {
          gateway: input.gateway,
          attached: () => state.socket?.readyState === WebSocket.OPEN,
          settled: state.settled,
        };
        carriers.set(input.runId, carrier);
        runFork(
          input.runId,
          Effect.scoped(runCarrier(input, options, state)).pipe(
            logFailure("A Boat tunnel carrier failed"),
            Effect.ensuring(
              Effect.sync(() => {
                Deferred.doneUnsafe(state.settled, Exit.void);
                if (carriers.get(input.runId) === carrier) carriers.delete(input.runId);
              }),
            ),
          ),
        );
      });
    const release = (runId: string) => FiberMap.remove(fibers, runId);
    const attached = (runId: string) => Effect.sync(() => carriers.get(runId)?.attached() ?? false);
    const settled = (runId: string) =>
      Effect.suspend(() => {
        const carrier = carriers.get(runId);
        return carrier === undefined ? Effect.void : Deferred.await(carrier.settled);
      });
    return BoatTunnelCarrier.of({ ensure, release, attached, settled });
  });

export const layer: Layer.Layer<BoatTunnelCarrier, Config.ConfigError> = Layer.effect(
  BoatTunnelCarrier,
  make,
);
