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
  Queue,
  Redacted,
  Result,
  Schema,
  type Scope,
} from "effect";
import { WebSocket } from "ws";

import {
  NODE_RESOURCE_TUNNEL_QUEUE_CAPACITY,
  NodeOwnershipError,
  type NodeResourceTunnelChannel,
} from "../../../nodes/hub/service.js";
import type { BoatTunnelConnection } from "../../boat/execution/shared.js";
import {
  RESOURCE_TUNNEL_BACKLOG_BYTES,
  RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES,
  type GatewayRelayEndpoint,
} from "../network-policy.js";
import {
  ResourceTunnelCarrier,
  type BoatWsResourceTunnelCarrierInput,
  type PairedNodeResourceTunnelCarrierInput,
  type ResourceTunnelCarrierInput,
  type ResourceTunnelCarrierOptions,
} from "./service.js";

/**
 * Carrier timings with production defaults; tests shorten them via `ConfigProvider`.
 * Preserves the existing `SEALANT_BOAT_TUNNEL_*` env keys so Boat deployments keep working unchanged.
 */
export const ResourceTunnelCarrierConfig: Config.Config<ResourceTunnelCarrierOptions> = Config.all({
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

const GONE_STATUSES = new Set([401, 403, 404, 409, 410]);
const REPLACED = 1012;
const ABNORMAL = 1006;

interface CarrierRecord {
  readonly identityKey: string;
  readonly nodeId: string | undefined;
  readonly attached: () => boolean;
  readonly settled: Deferred.Deferred<void>;
}

interface BoatCarrierState {
  socket: WebSocket | null;
  readonly settled: Deferred.Deferred<void>;
}

interface PairedNodeCarrierState {
  attached: boolean;
  readonly settled: Deferred.Deferred<void>;
}

interface Closed {
  readonly code: number;
}

const carrierIdentityKey = <E>(input: ResourceTunnelCarrierInput<E>): string =>
  input.kind === "boat-ws"
    ? `boat:${input.gateway.host}:${String(input.gateway.port)}`
    : `node:${input.nodeId}:${input.ownerUserId}:${String(input.streamId)}:${input.gateway.host}:${String(input.gateway.port)}`;

class UdpConnectError extends Schema.TaggedError<UdpConnectError>()("UdpConnectError", {
  message: Schema.String,
}) {}

const acquireConnectedUdpSocket = (
  gateway: GatewayRelayEndpoint,
  onMessage: (datagram: Buffer) => void,
): Effect.Effect<dgram.Socket, UdpConnectError, Scope.Scope> =>
  // Connect inside acquire so any failed DNS/connect closes its FD immediately and never
  // accumulates sockets or finalizers on the carrier's lifetime scope across retries.
  Effect.acquireRelease(
    Effect.callback<dgram.Socket, UdpConnectError>((resume) => {
      const socket = dgram.createSocket("udp4");
      socket.on("message", onMessage);
      let settled = false;
      const closeQuietly = () => {
        try {
          socket.close();
        } catch {
          // Already closed.
        }
      };
      const onConnect = () => {
        if (settled) return;
        settled = true;
        socket.off("error", onError);
        socket.on("error", () => {});
        resume(Effect.succeed(socket));
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        socket.off("connect", onConnect);
        socket.on("error", () => {});
        closeQuietly();
        resume(
          Effect.fail(
            new UdpConnectError({
              message: `UDP connect to ${gateway.host}:${String(gateway.port)} failed: ${err.message}`,
            }),
          ),
        );
      };
      socket.once("connect", onConnect);
      socket.once("error", onError);
      try {
        socket.connect(gateway.port, gateway.host);
      } catch (err) {
        onError(err instanceof Error ? err : new Error(String(err)));
      }
      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          socket.off("connect", onConnect);
          socket.off("error", onError);
          socket.on("error", () => {});
          closeQuietly();
        }
      });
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

/** Boat outbound WebSocket carrier loop (`/sealant/tunnel`). */
const runBoatWsCarrier = <E>(
  input: BoatWsResourceTunnelCarrierInput<E>,
  options: ResourceTunnelCarrierOptions,
  carrier: BoatCarrierState,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const settle = () => {
      Deferred.doneUnsafe(carrier.settled, Exit.void);
    };
    let delay = options.reconnectMinMs;
    let gone = 0;
    const backOff = Effect.suspend(() => {
      const wait = delay;
      delay = Math.min(delay * 2, options.reconnectMaxMs);
      return Effect.sleep(Duration.millis(wait));
    });

    let udp: dgram.Socket;
    for (;;) {
      const bound = yield* Effect.result(
        acquireConnectedUdpSocket(input.gateway, (datagram) => {
          const ws = carrier.socket;
          if (
            ws?.readyState === WebSocket.OPEN &&
            ws.bufferedAmount < RESOURCE_TUNNEL_BACKLOG_BYTES
          ) {
            ws.send(datagram, { binary: true });
          }
        }),
      );
      if (Result.isSuccess(bound)) {
        udp = bound.success;
        break;
      }
      settle();
      yield* Effect.logWarning(
        `Boat tunnel carrier · run ${input.runId}: ${bound.failure.message}; retrying`,
      );
      yield* backOff;
    }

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
                if (datagram.length <= RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES) udp.send(datagram);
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
      const material = yield* Effect.result(input.connection);
      if (Result.isFailure(material)) {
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

/**
 * Paired-node multiplexed WSS resource tunnel carrier loop: bridges the server gateway's UDP port
 * to `NodeWssClient.openResourceTunnel({ nodeId, ownerUserId, streamId })`.
 * Stops immediately on `4001` revocation or ownership refusal; reconnects cleanly across transient
 * node disconnects; drops excess UDP datagrams cleanly under backpressure without stalling control.
 */
const runPairedNodeCarrier = (
  input: PairedNodeResourceTunnelCarrierInput,
  options: ResourceTunnelCarrierOptions,
  state: PairedNodeCarrierState,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const settle = () => {
      Deferred.doneUnsafe(state.settled, Exit.void);
    };
    let delay = options.reconnectMinMs;
    const backOff = Effect.suspend(() => {
      const wait = delay;
      delay = Math.min(delay * 2, options.reconnectMaxMs);
      return Effect.sleep(Duration.millis(wait));
    });

    // Bounded dropping queue between UDP `message` callback and the active WSS channel writer.
    const outboundFromGateway = yield* Effect.acquireRelease(
      Queue.dropping<Uint8Array, Cause.Done>(NODE_RESOURCE_TUNNEL_QUEUE_CAPACITY),
      (queue) => Queue.shutdown(queue),
    );

    let udp: dgram.Socket;
    for (;;) {
      const bound = yield* Effect.result(
        acquireConnectedUdpSocket(input.gateway, (datagram) => {
          if (!state.attached) return;
          if (
            datagram.byteLength === 0 ||
            datagram.byteLength > RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES
          ) {
            return;
          }
          Queue.offerUnsafe(outboundFromGateway, new Uint8Array(datagram));
        }),
      );
      if (Result.isSuccess(bound)) {
        udp = bound.success;
        break;
      }
      settle();
      yield* Effect.logWarning(
        `Resource tunnel carrier · paired node ${input.nodeId} run ${input.runId}: ${bound.failure.message}; retrying`,
      );
      yield* backOff;
    }

    const attachOnce = (channel: NodeResourceTunnelChannel) =>
      Effect.scoped(
        Effect.gen(function* () {
          state.attached = true;
          delay = options.reconnectMinMs;
          settle();
          const pumpStopped = yield* Deferred.make<"disconnected">();
          const signalPumpStopped = () => {
            Deferred.doneUnsafe(pumpStopped, Exit.succeed("disconnected" as const));
          };
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              state.attached = false;
            }).pipe(Effect.andThen(channel.close().pipe(Effect.ignore))),
          );

          // Node -> Server gateway UDP pump. Any unexpected exit triggers immediate re-attach.
          yield* Effect.gen(function* () {
            for (;;) {
              const next = yield* Queue.take(channel.incoming).pipe(Effect.exit);
              if (Exit.isFailure(next)) return;
              const datagram = next.value;
              if (
                datagram.byteLength > 0 &&
                datagram.byteLength <= RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES
              ) {
                udp.send(datagram);
              }
            }
          }).pipe(
            Effect.onExit((exit) =>
              Exit.hasInterrupts(exit) ? Effect.void : Effect.sync(signalPumpStopped),
            ),
            logFailure(
              `Resource tunnel carrier · paired node ${input.nodeId} run ${input.runId}: inbound UDP pump failed`,
            ),
            Effect.forkScoped,
          );

          // Server gateway UDP -> Node WSS datagram pump. Any exit triggers immediate re-attach.
          yield* Effect.gen(function* () {
            for (;;) {
              const next = yield* Queue.take(outboundFromGateway).pipe(Effect.exit);
              if (Exit.isFailure(next)) return;
              const sent = yield* Effect.result(channel.send(next.value));
              if (Result.isFailure(sent)) return;
            }
          }).pipe(
            Effect.onExit((exit) =>
              Exit.hasInterrupts(exit) ? Effect.void : Effect.sync(signalPumpStopped),
            ),
            logFailure(
              `Resource tunnel carrier · paired node ${input.nodeId} run ${input.runId}: outbound WSS pump failed`,
            ),
            Effect.forkScoped,
          );

          return yield* Effect.raceFirst(
            Deferred.await(channel.closed),
            Deferred.await(pumpStopped),
          );
        }),
      );

    for (;;) {
      const attempt = yield* Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* Effect.result(
            input.client.openResourceTunnel({
              nodeId: input.nodeId,
              ownerUserId: input.ownerUserId,
              streamId: input.streamId,
            }),
          );
          if (Result.isFailure(opened)) {
            settle();
            if (opened.failure instanceof NodeOwnershipError) {
              return "unauthorized" as const;
            }
            return "offline" as const;
          }
          return yield* attachOnce(opened.success);
        }),
      );

      if (attempt === "unauthorized" || attempt === "released") {
        return;
      }
      if (attempt === "revoked") {
        yield* Effect.logInfo(
          `Resource tunnel carrier · paired node ${input.nodeId} run ${input.runId}: node revoked (4001), stopping carrier`,
        );
        if (input.onRevoked !== undefined) {
          yield* input
            .onRevoked()
            .pipe(logFailure("Resource tunnel carrier: onRevoked hook failed"), Effect.ignore);
        }
        return;
      }
      if (attempt === "replaced") {
        // The hub already admitted the paired node's replacement WSS connection (1012), so
        // re-attach promptly instead of waiting Boat's 5-minute `replacedHoldOffMs`.
        delay = options.reconnectMinMs;
        yield* Effect.sleep(Duration.millis(options.reconnectMinMs));
        continue;
      }
      yield* backOff;
    }
  });

/** The live shared carrier: one fiber per run in this process, closed cleanly with the layer. */
export const make: Effect.Effect<
  ResourceTunnelCarrier["Service"],
  Config.ConfigError,
  Scope.Scope
> = Effect.gen(function* () {
  const options = yield* ResourceTunnelCarrierConfig;
  const fibers = yield* FiberMap.make<string>();
  const runFork = yield* FiberMap.runtime(fibers)().pipe(
    Effect.updateContext((context: Context.Context<never>) => servicesOf(context)),
  );
  const carriers = new Map<string, CarrierRecord>();

  const ensure = <E>(input: ResourceTunnelCarrierInput<E>) =>
    Effect.sync(() => {
      const identityKey = carrierIdentityKey(input);
      const existing = carriers.get(input.runId);
      if (existing !== undefined && existing.identityKey === identityKey) {
        return;
      }

      const settled = Deferred.makeUnsafe<void>();
      let record: CarrierRecord;
      let program: Effect.Effect<void, never, Scope.Scope>;

      if (input.kind === "boat-ws") {
        const state: BoatCarrierState = { socket: null, settled };
        record = {
          identityKey,
          nodeId: undefined,
          attached: () => state.socket?.readyState === WebSocket.OPEN,
          settled,
        };
        program = runBoatWsCarrier(input, options, state);
      } else {
        const state: PairedNodeCarrierState = { attached: false, settled };
        record = {
          identityKey,
          nodeId: input.nodeId,
          attached: () => state.attached,
          settled,
        };
        program = runPairedNodeCarrier(input, options, state);
      }

      carriers.set(input.runId, record);
      runFork(
        input.runId,
        Effect.scoped(program).pipe(
          logFailure("A resource tunnel carrier failed"),
          Effect.ensuring(
            Effect.sync(() => {
              Deferred.doneUnsafe(settled, Exit.void);
              if (carriers.get(input.runId) === record) carriers.delete(input.runId);
            }),
          ),
        ),
      );
    });

  const release = (runId: string) => FiberMap.remove(fibers, runId);

  const releaseNode = (nodeId: string) =>
    Effect.gen(function* () {
      const runIds: Array<string> = [];
      for (const [runId, entry] of carriers) {
        if (entry.nodeId === nodeId) runIds.push(runId);
      }
      for (const runId of runIds) {
        yield* FiberMap.remove(fibers, runId);
      }
    });

  const attached = (runId: string) => Effect.sync(() => carriers.get(runId)?.attached() ?? false);

  const settled = (runId: string) =>
    Effect.suspend(() => {
      const carrier = carriers.get(runId);
      return carrier === undefined ? Effect.void : Deferred.await(carrier.settled);
    });

  return ResourceTunnelCarrier.of({ ensure, release, releaseNode, attached, settled });
});

export const layer: Layer.Layer<ResourceTunnelCarrier, Config.ConfigError> = Layer.effect(
  ResourceTunnelCarrier,
  make,
);
