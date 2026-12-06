import { EventEmitter } from "node:events";

import { describe, expect, it } from "@effect/vitest";
import {
  ComputeNodesRepo,
  ComputeNodesRepoMemory,
  ControlPlaneEventBusLayer,
  ControlPlaneEventBusTest,
} from "@sealant/db";
import { logFailure } from "@sealant/observability";
import { Deferred, Duration, Effect, Exit, Fiber, Layer, Queue, Redacted } from "effect";

import * as NodePairingServiceLayer from "../pairing/layer.js";
import { NodePairingService } from "../pairing/service.js";
import {
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  NODE_MAX_FRAME_PAYLOAD_BYTES,
  type NodeFrame,
} from "../protocol.js";
import { WS_READY_STATE_CLOSED, WS_READY_STATE_OPEN } from "./connection.js";
import * as NodeWssHubLayer from "./layer.js";
import {
  NODE_WS_CLOSE_REPLACED,
  NODE_WS_CLOSE_REVOKED,
  NodeOwnershipError,
  NodeRpcTimeoutError,
  NodeStreamClosedError,
  NodeWssHub,
  type NodeHubEventEnvelope,
  type NodeSocket,
} from "./service.js";

/** Faithful fake WebSocket implementing {@link NodeSocket} (including pause/resume) for hub tests. */
class FakeNodeSocket extends EventEmitter implements NodeSocket {
  readyState = WS_READY_STATE_OPEN;
  bufferedAmount = 0;
  readonly sent: Array<Uint8Array> = [];
  readonly sentFrames: Array<NodeFrame> = [];
  closeCodes: Array<{ readonly code: number | undefined; readonly reason: string | undefined }> =
    [];
  terminated = false;
  pings = 0;
  autoPong = true;
  paused = false;
  hangSendCallback = false;
  private readonly pausedFrames: Array<Uint8Array> = [];
  onOutboundFrame?: (frame: NodeFrame, socket: FakeNodeSocket) => void;

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    while (
      !this.paused &&
      this.pausedFrames.length > 0 &&
      this.readyState === WS_READY_STATE_OPEN
    ) {
      const next = this.pausedFrames.shift();
      if (next !== undefined) {
        this.emit("message", next, true);
      }
    }
  }

  send(data: Uint8Array, callback?: (error?: Error | null) => void): void {
    if (this.readyState !== WS_READY_STATE_OPEN) {
      callback?.(new Error("socket not open"));
      return;
    }
    const copy = new Uint8Array(data);
    this.sent.push(copy);
    const decoded = decodeNodeFrame(copy);
    if (decoded.ok) {
      this.sentFrames.push(decoded.frame);
      this.onOutboundFrame?.(decoded.frame, this);
    }
    if (!this.hangSendCallback) {
      callback?.(null);
    }
  }

  ping(): void {
    this.pings += 1;
    if (this.autoPong && this.readyState === WS_READY_STATE_OPEN) {
      this.emit("pong");
    }
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === WS_READY_STATE_CLOSED) return;
    this.closeCodes.push({ code, reason });
    this.readyState = WS_READY_STATE_CLOSED;
    this.emit("close", code ?? 1000, Buffer.from(reason ?? ""));
  }

  terminate(): void {
    this.terminated = true;
    if (this.readyState === WS_READY_STATE_CLOSED) return;
    this.readyState = WS_READY_STATE_CLOSED;
    this.emit("close", 1006, Buffer.alloc(0));
  }

  deliver(frame: NodeFrame): void {
    const encoded = encodeNodeFrame(frame);
    if (this.paused) {
      this.pausedFrames.push(encoded);
      return;
    }
    this.emit("message", encoded, true);
  }
}

const makeTestLayer = () => {
  const deps = Layer.mergeAll(
    ComputeNodesRepoMemory.layerMemory,
    ControlPlaneEventBusLayer.layerMemory,
  );
  return Layer.mergeAll(NodePairingServiceLayer.layerNoDeps, NodeWssHubLayer.layerNoDeps).pipe(
    Layer.provideMerge(deps),
  );
};

const forkAttached = (
  hub: NodeWssHub["Service"],
  input: Parameters<NodeWssHub["Service"]["attachConnection"]>[0],
) =>
  hub.attachConnection(input).pipe(logFailure("test attachConnection failed"), Effect.forkScoped);

describe("NodeWssHub", () => {
  it.live("tracks online status, persists heartbeat capabilities, and round-trips RPCs", () =>
    Effect.gen(function* () {
      const pairing = yield* NodePairingService;
      const hub = yield* NodeWssHub;
      const repo = yield* ComputeNodesRepo;

      const created = yield* pairing.createPairing({
        ownerUserId: "usr_alice",
        organizationId: "org_1",
        name: "alice-pc",
      });
      const { node } = yield* pairing.exchangePairing({ code: created.code });

      const socket = new FakeNodeSocket();
      socket.onOutboundFrame = (frame, sock) => {
        if (frame.kind === "rpc-request") {
          sock.deliver({
            kind: "rpc-response",
            streamId: frame.streamId,
            payload: encodeJsonPayload({ ok: true, result: { pong: true } }),
          });
        }
      };

      const events: Array<NodeHubEventEnvelope> = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* hub.subscribeEvents((envelope) =>
            Effect.sync(() => {
              events.push(envelope);
            }),
          );

          const attachFiber = yield* forkAttached(hub, {
            nodeId: node.id,
            ownerUserId: node.ownerUserId,
            organizationId: node.organizationId,
            socket,
          });

          yield* Effect.sleep(Duration.millis(20));
          expect(yield* hub.isConnected(node.id)).toBe(true);

          // Send heartbeat with capabilities.
          socket.deliver({
            kind: "event",
            streamId: 0,
            payload: encodeJsonPayload({
              type: "heartbeat",
              capabilities: {
                runtimes: ["docker", "host-vm"],
                os: "linux",
                arch: "x86_64",
                cpuCount: 16,
                memoryBytes: 64 * 1024 ** 3,
                diskFreeBytes: 400 * 1024 ** 3,
                cachedImageDigests: ["sha256:aaa"],
                nodeAgentVersion: "0.40.0",
              },
            }),
          });
          yield* Effect.sleep(Duration.millis(20));

          const persisted = yield* repo.getNodeById(node.id);
          expect(persisted?.status).toBe("online");
          expect(persisted?.capabilitiesJson?.runtimes).toEqual(["docker", "host-vm"]);
          expect(events.some((e) => e.event.type === "heartbeat")).toBe(true);

          // Owner RPC succeeds.
          const rpcResult = yield* hub.callRpc({
            nodeId: node.id,
            ownerUserId: "usr_alice",
            request: { method: "capabilities" },
          });
          expect(rpcResult).toEqual({ pong: true });

          // Foreign owner RPC fails closed (A27).
          const refused = yield* Effect.flip(
            hub.callRpc({
              nodeId: node.id,
              ownerUserId: "usr_bob",
              request: { method: "capabilities" },
            }),
          );
          expect(refused).toBeInstanceOf(NodeOwnershipError);

          // Disconnect marks node offline.
          socket.close(1000, "bye");
          yield* Fiber.join(attachFiber);
          expect(yield* hub.isConnected(node.id)).toBe(false);
          expect((yield* repo.getNodeById(node.id))?.status).toBe("offline");
        }),
      );
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.live(
    "multiplexes streams, checks write liveness after close, and drops slow readers past byte cap",
    () =>
      Effect.gen(function* () {
        const pairing = yield* NodePairingService;
        const hub = yield* NodeWssHub;

        const created = yield* pairing.createPairing({
          ownerUserId: "usr_alice",
          name: "alice-pc",
        });
        const { node } = yield* pairing.exchangePairing({ code: created.code });

        const socket = new FakeNodeSocket();
        socket.onOutboundFrame = (frame, sock) => {
          if (frame.kind === "control-data") {
            sock.deliver({
              kind: "control-data",
              streamId: frame.streamId,
              payload: frame.payload,
            });
          } else if (frame.kind === "rpc-request") {
            sock.deliver({
              kind: "rpc-response",
              streamId: frame.streamId,
              payload: encodeJsonPayload({ ok: true, result: { ok: true } }),
            });
          }
        };

        yield* Effect.scoped(
          Effect.gen(function* () {
            const attachFiber = yield* forkAttached(hub, {
              nodeId: node.id,
              ownerUserId: node.ownerUserId,
              organizationId: null,
              socket,
              ingress: {
                maxStreamPendingBytes: 64,
                maxConnectionPendingBytes: 128,
                maxStreamQueueCapacity: 16,
              },
            });
            yield* Effect.sleep(Duration.millis(20));

            // Normal bidirectional echo + write after local close fails with NodeStreamClosedError.
            const closedStreamId = yield* Effect.scoped(
              Effect.gen(function* () {
                const stream = yield* hub.openStream({
                  nodeId: node.id,
                  ownerUserId: "usr_alice",
                  kind: "control",
                  open: { resourceId: "ctr_1", runId: "run_1" },
                });
                yield* stream.write(new Uint8Array([1, 2, 3, 4]));
                const echoed = yield* Queue.take(stream.incoming);
                expect([...echoed]).toEqual([1, 2, 3, 4]);

                yield* stream.close();
                const afterClose = yield* Effect.flip(stream.write(new Uint8Array([5])));
                expect(afterClose).toBeInstanceOf(NodeStreamClosedError);
                return stream.streamId;
              }),
            );

            expect(
              socket.sentFrames.some(
                (f) => f.kind === "control-close" && f.streamId === closedStreamId,
              ),
            ).toBe(true);

            // Slow/abandoned reader exceeding maxStreamPendingBytes closes ONLY that stream via Queue.shutdown.
            yield* Effect.scoped(
              Effect.gen(function* () {
                const slow = yield* hub.openStream({
                  nodeId: node.id,
                  ownerUserId: "usr_alice",
                  kind: "forward",
                  open: { resourceId: "ctr_1", port: 8080, protocol: "tcp" },
                });
                // Flood 90 bytes (> 64-byte cap) without draining `slow.incoming`.
                socket.deliver({
                  kind: "forward-data",
                  streamId: slow.streamId,
                  payload: new Uint8Array(30),
                });
                socket.deliver({
                  kind: "forward-data",
                  streamId: slow.streamId,
                  payload: new Uint8Array(30),
                });
                socket.deliver({
                  kind: "forward-data",
                  streamId: slow.streamId,
                  payload: new Uint8Array(30),
                });
                yield* Effect.sleep(Duration.millis(20));

                expect(
                  socket.sentFrames.some(
                    (f) => f.kind === "forward-close" && f.streamId === slow.streamId,
                  ),
                ).toBe(true);
                const writeAfterOverflow = yield* Effect.flip(slow.write(new Uint8Array([1])));
                expect(writeAfterOverflow).toBeInstanceOf(NodeStreamClosedError);
                // Abandoned reader queue was shut down, not left hanging forever.
                const takeExit = yield* Effect.exit(Queue.take(slow.incoming));
                expect(Exit.isFailure(takeExit)).toBe(true);
              }),
            );

            // Connection remains healthy for RPCs after a single slow stream was dropped.
            const rpc = yield* hub.callRpc({
              nodeId: node.id,
              ownerUserId: "usr_alice",
              request: { method: "capabilities" },
            });
            expect(rpc).toEqual({ ok: true });

            socket.close(1000, "done");
            yield* Fiber.join(attachFiber);
          }),
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.live("replaces older connection with 1012 and handles multi-replica bus events", () =>
    Effect.gen(function* () {
      const pairing = yield* NodePairingService;
      const hub = yield* NodeWssHub;
      const repo = yield* ComputeNodesRepo;
      const busTest = yield* ControlPlaneEventBusTest;

      const created = yield* pairing.createPairing({
        ownerUserId: "usr_alice",
        name: "alice-pc",
      });
      const { node } = yield* pairing.exchangePairing({ code: created.code });

      const first = new FakeNodeSocket();
      const second = new FakeNodeSocket();
      const third = new FakeNodeSocket();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const f1 = yield* forkAttached(hub, {
            nodeId: node.id,
            ownerUserId: node.ownerUserId,
            organizationId: null,
            socket: first,
          });
          yield* Effect.sleep(Duration.millis(20));

          const f2 = yield* forkAttached(hub, {
            nodeId: node.id,
            ownerUserId: node.ownerUserId,
            organizationId: null,
            socket: second,
          });
          yield* Fiber.join(f1);

          expect(first.closeCodes[0]?.code).toBe(NODE_WS_CLOSE_REPLACED);
          expect(yield* hub.isConnected(node.id)).toBe(true);
          expect((yield* repo.getNodeById(node.id))?.status).toBe("online");

          // Delayed/stale `compute_node.connected` event whose connectionId differs from the DB's
          // current activeConnectionId MUST NOT close the live valid socket.
          yield* busTest.publish({
            type: "compute_node.connected",
            nodeId: node.id,
            ownerUserId: node.ownerUserId,
            connectionId: "delayed-stale-connection-id",
            updatedAt: new Date().toISOString(),
          });
          yield* Effect.sleep(Duration.millis(25));
          expect(yield* hub.isConnected(node.id)).toBe(true);
          expect(second.closeCodes).toHaveLength(0);

          // Real cross-replica replacement (sibling replica updates DB first, then Postgres emits
          // NOTIFY) severs `second` with 1012 without clobbering DB status to offline.
          yield* repo.markNodeOnline({
            nodeId: node.id,
            seenAt: new Date(),
            connectionId: "remote-replica-connection-id",
          });
          yield* busTest.publish({
            type: "compute_node.connected",
            nodeId: node.id,
            ownerUserId: node.ownerUserId,
            connectionId: "remote-replica-connection-id",
            updatedAt: new Date().toISOString(),
          });
          yield* Fiber.join(f2);
          expect(second.closeCodes[0]?.code).toBe(NODE_WS_CLOSE_REPLACED);
          expect((yield* repo.getNodeById(node.id))?.status).toBe("online");

          // Attach third socket, then simulate cross-replica revocation (DB revoked + NOTIFY) -> 4001.
          const f3 = yield* forkAttached(hub, {
            nodeId: node.id,
            ownerUserId: node.ownerUserId,
            organizationId: null,
            socket: third,
          });
          yield* Effect.sleep(Duration.millis(20));
          expect(yield* hub.isConnected(node.id)).toBe(true);

          yield* repo.revokeNodeForOwner({
            nodeId: node.id,
            ownerUserId: node.ownerUserId,
            at: new Date(),
          });
          yield* busTest.publish({
            type: "compute_node.revoked",
            nodeId: node.id,
            ownerUserId: node.ownerUserId,
            updatedAt: new Date().toISOString(),
          });
          yield* Fiber.join(f3);
          expect(third.closeCodes[0]?.code).toBe(NODE_WS_CLOSE_REVOKED);
          expect(yield* hub.isConnected(node.id)).toBe(false);
        }),
      );
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.live(
    "serializes concurrent revoke-during-connect and preserves early heartbeats while paused",
    () =>
      Effect.gen(function* () {
        const baseRepo = yield* ComputeNodesRepoMemory.makeMemory;
        const gateStart = yield* Deferred.make<void>();
        const gateRelease = yield* Deferred.make<void>();
        const raceGateStart = yield* Deferred.make<void>();
        const raceGateRelease = yield* Deferred.make<void>();
        let onlineCall = 0;

        const gatedRepoLayer = Layer.succeed(ComputeNodesRepo, {
          ...baseRepo,
          markNodeOnline: (input) =>
            Effect.gen(function* () {
              onlineCall += 1;
              if (onlineCall === 1) {
                yield* Deferred.succeed(gateStart, undefined);
                yield* Deferred.await(gateRelease);
              } else if (onlineCall === 2) {
                yield* Deferred.succeed(raceGateStart, undefined);
                yield* Deferred.await(raceGateRelease);
              }
              return yield* baseRepo.markNodeOnline(input);
            }),
        });

        const testLayer = Layer.mergeAll(
          NodePairingServiceLayer.layerNoDeps,
          NodeWssHubLayer.layerNoDeps,
        ).pipe(
          Layer.provideMerge(gatedRepoLayer),
          Layer.provide(ControlPlaneEventBusLayer.layerMemory),
        );

        yield* Effect.gen(function* () {
          const pairing = yield* NodePairingService;
          const hub = yield* NodeWssHub;
          const repo = yield* ComputeNodesRepo;

          // 1. Early heartbeat delivered while socket is paused during slow markNodeOnline is NOT lost.
          const p1 = yield* pairing.createPairing({ ownerUserId: "usr_alice", name: "early-hb" });
          const { node: node1 } = yield* pairing.exchangePairing({ code: p1.code });
          const earlySock = new FakeNodeSocket();
          earlySock.pause();

          yield* Effect.scoped(
            Effect.gen(function* () {
              const f = yield* forkAttached(hub, {
                nodeId: node1.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: earlySock,
              });
              yield* Deferred.await(gateStart);

              // Heartbeat arrives BEFORE markNodeOnline finishes.
              earlySock.deliver({
                kind: "event",
                streamId: 0,
                payload: encodeJsonPayload({
                  type: "heartbeat",
                  capabilities: {
                    runtimes: ["docker"],
                    os: "linux",
                    arch: "x86_64",
                    cpuCount: 8,
                    memoryBytes: 16 * 1024 ** 3,
                    diskFreeBytes: 100 * 1024 ** 3,
                    cachedImageDigests: [],
                    nodeAgentVersion: "0.40.0",
                  },
                }),
              });

              // Release markNodeOnline -> socket resumes and processes the buffered heartbeat.
              yield* Deferred.succeed(gateRelease, undefined);
              yield* Effect.sleep(Duration.millis(25));
              expect((yield* hub.connectionInfo(node1.id))?.capabilities?.runtimes).toEqual([
                "docker",
              ]);

              earlySock.close(1000, "done");
              yield* Fiber.join(f);
            }),
          );

          // 2. Concurrent revoke-during-connect: while attachConnection is blocked inside
          // markNodeOnline, revokeNodeForOwner + hub.disconnectNode race concurrently. Once
          // markNodeOnline unblocks, it returns null and refuses the socket with 4001 (never in active).
          const p2 = yield* pairing.createPairing({ ownerUserId: "usr_alice", name: "race-node" });
          const { node: node2 } = yield* pairing.exchangePairing({ code: p2.code });

          const revokedSock = new FakeNodeSocket();
          yield* Effect.scoped(
            Effect.gen(function* () {
              const attachFiber = yield* forkAttached(hub, {
                nodeId: node2.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: revokedSock,
              });
              yield* Deferred.await(raceGateStart);

              // Concurrently revoke in DB and request hub disconnect while admission holds the lock.
              yield* repo.revokeNodeForOwner({
                nodeId: node2.id,
                ownerUserId: "usr_alice",
                at: new Date(),
              });
              const disconnectFiber = yield* hub
                .disconnectNode(node2.id, NODE_WS_CLOSE_REVOKED, "revoked")
                .pipe(logFailure("test concurrent disconnect failed"), Effect.forkScoped);

              yield* Deferred.succeed(raceGateRelease, undefined);
              yield* Fiber.join(attachFiber);
              yield* Fiber.join(disconnectFiber);
            }),
          );
          expect(revokedSock.closeCodes[0]?.code).toBe(NODE_WS_CLOSE_REVOKED);
          expect(yield* hub.isConnected(node2.id)).toBe(false);

          // 3. Early close before attach runs never leaks `active`.
          const p3 = yield* pairing.createPairing({
            ownerUserId: "usr_alice",
            name: "early-close",
          });
          const { node: node3 } = yield* pairing.exchangePairing({ code: p3.code });
          const closedSock = new FakeNodeSocket();
          closedSock.close(1000, "gone");
          yield* hub.attachConnection({
            nodeId: node3.id,
            ownerUserId: "usr_alice",
            organizationId: null,
            socket: closedSock,
          });
          expect(yield* hub.isConnected(node3.id)).toBe(false);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.live(
    "terminates dead peers, stalled backpressure, hung ws.send callbacks, and enforces end-to-end RPC timeouts",
    () =>
      Effect.gen(function* () {
        const pairing = yield* NodePairingService;
        const hub = yield* NodeWssHub;

        const created = yield* pairing.createPairing({
          ownerUserId: "usr_alice",
          name: "sleeping-laptop",
        });
        const { node, token } = yield* pairing.exchangePairing({ code: created.code });
        expect(Redacted.value(token).length).toBeGreaterThan(0);

        const sleeping = new FakeNodeSocket();
        sleeping.autoPong = false;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const attachFiber = yield* forkAttached(hub, {
              nodeId: node.id,
              ownerUserId: node.ownerUserId,
              organizationId: null,
              socket: sleeping,
              liveness: {
                pingEvery: Duration.millis(25),
                highWaterBytes: 16,
                stallLimit: Duration.millis(40),
              },
            });

            yield* Fiber.join(attachFiber);
            expect(sleeping.terminated).toBe(true);
            expect(yield* hub.isConnected(node.id)).toBe(false);
          }),
        );

        // Stalled write past highWaterBytes terminates socket cleanly.
        const stalled = new FakeNodeSocket();
        stalled.bufferedAmount = 1024;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const attachFiber = yield* forkAttached(hub, {
              nodeId: node.id,
              ownerUserId: node.ownerUserId,
              organizationId: null,
              socket: stalled,
              liveness: {
                pingEvery: Duration.seconds(30),
                highWaterBytes: 16,
                stallLimit: Duration.millis(40),
              },
            });
            yield* Effect.sleep(Duration.millis(20));

            const err = yield* Effect.flip(
              hub.callRpc({
                nodeId: node.id,
                ownerUserId: "usr_alice",
                request: { method: "capabilities" },
              }),
            );
            expect(err).toBeInstanceOf(NodeStreamClosedError);
            expect(stalled.terminated).toBe(true);
            yield* Fiber.join(attachFiber);
          }),
        );

        // Hung `ws.send` callback (even with bufferedAmount === 0) is bounded by stallLimit.
        const hungCallback = new FakeNodeSocket();
        hungCallback.hangSendCallback = true;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const attachFiber = yield* forkAttached(hub, {
              nodeId: node.id,
              ownerUserId: node.ownerUserId,
              organizationId: null,
              socket: hungCallback,
              liveness: {
                pingEvery: Duration.seconds(30),
                highWaterBytes: 1024,
                stallLimit: Duration.millis(40),
              },
            });
            yield* Effect.sleep(Duration.millis(20));

            const err = yield* Effect.flip(
              hub.callRpc({
                nodeId: node.id,
                ownerUserId: "usr_alice",
                request: { method: "capabilities" },
              }),
            );
            expect(err).toBeInstanceOf(NodeStreamClosedError);
            expect(hungCallback.terminated).toBe(true);
            yield* Fiber.join(attachFiber);
          }),
        );

        // End-to-end RPC timeout fires at 30ms AND does NOT cancel the connection-scoped 80ms
        // stallLimit watchdog, which still terminates the wedged socket cleanly.
        const slowSend = new FakeNodeSocket();
        slowSend.hangSendCallback = true;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const attachFiber = yield* forkAttached(hub, {
              nodeId: node.id,
              ownerUserId: node.ownerUserId,
              organizationId: null,
              socket: slowSend,
              liveness: {
                pingEvery: Duration.seconds(30),
                highWaterBytes: 1024,
                stallLimit: Duration.millis(80),
              },
            });
            yield* Effect.sleep(Duration.millis(20));

            const err = yield* Effect.flip(
              hub.callRpc({
                nodeId: node.id,
                ownerUserId: "usr_alice",
                request: { method: "capabilities" },
                timeout: Duration.millis(30),
              }),
            );
            expect(err).toBeInstanceOf(NodeRpcTimeoutError);
            // The connection-scoped watchdog continues running and terminates the wedged socket.
            yield* Fiber.join(attachFiber);
            expect(slowSend.terminated).toBe(true);
          }),
        );

        // Timed-out RPC waiting on backpressure does NOT transmit once buffer drains, and an
        // oversized (>4 MiB) outbound frame fails cleanly without hanging the caller.
        const backpressured = new FakeNodeSocket();
        backpressured.bufferedAmount = 1024;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const attachFiber = yield* forkAttached(hub, {
              nodeId: node.id,
              ownerUserId: node.ownerUserId,
              organizationId: null,
              socket: backpressured,
              liveness: {
                pingEvery: Duration.seconds(30),
                highWaterBytes: 16,
                stallLimit: Duration.seconds(5),
              },
            });
            yield* Effect.sleep(Duration.millis(20));

            const timedOut = yield* Effect.flip(
              hub.callRpc({
                nodeId: node.id,
                ownerUserId: "usr_alice",
                request: { method: "capabilities" },
                timeout: Duration.millis(30),
              }),
            );
            expect(timedOut).toBeInstanceOf(NodeRpcTimeoutError);

            // Buffer drains after the RPC already timed out -> expired frame must NEVER be sent.
            backpressured.bufferedAmount = 0;
            yield* Effect.sleep(Duration.millis(40));
            expect(backpressured.sentFrames).toHaveLength(0);

            // Oversized >4 MiB outbound payload settles immediately with NodeStreamClosedError.
            const oversizedErr = yield* Effect.flip(
              hub.sendResourceDatagram({
                nodeId: node.id,
                ownerUserId: "usr_alice",
                streamId: 1,
                datagram: new Uint8Array(NODE_MAX_FRAME_PAYLOAD_BYTES + 1),
              }),
            );
            expect(oversizedErr).toBeInstanceOf(NodeStreamClosedError);

            backpressured.close(1000, "done");
            yield* Fiber.join(attachFiber);
          }),
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
