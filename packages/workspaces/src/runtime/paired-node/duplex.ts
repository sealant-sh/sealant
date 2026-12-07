import { Duplex } from "node:stream";

import { logFailure, servicesOf } from "@sealant/observability";
import { Cause, Deferred, Effect, Exit, FiberSet, Queue, type Scope } from "effect";

import {
  NODE_MAX_FRAME_PAYLOAD_BYTES,
  NodeStreamClosedError,
  type NodeMultiplexedStream,
} from "../../nodes/index.js";

const toError = (cause: unknown): Error => {
  if (cause instanceof NodeStreamClosedError) return new Error(cause.reason);
  if (cause instanceof Error) return cause;
  return new Error(String(cause));
};

/**
 * Bridges a scoped {@link NodeMultiplexedStream} (`control` or `forward`) over `NodeWssHub` to a
 * standard Node.js `Duplex` byte stream (e.g. for `SealantClient.fromStream` or `/forward/v2`).
 *
 * All background read/write fibers live inside the caller's `Scope` and are interrupted cleanly
 * when either side closes or the scope releases. Every `_write` callback is guaranteed to settle
 * exactly once, even under scope interruption, defects, or an already-closed `FiberSet`.
 */
export const nodeStreamToDuplex = (
  stream: NodeMultiplexedStream,
): Effect.Effect<Duplex, never, Scope.Scope> =>
  Effect.gen(function* () {
    const fibers = yield* FiberSet.make<void, never>();
    // Capture ambient services only — never the caller's scope/span/memoMap (A22).
    const run = yield* FiberSet.runtime(fibers)().pipe(Effect.updateContext(servicesOf<never>));

    let readResume: Deferred.Deferred<void> | undefined;
    let closed = false;
    const pendingWriteCallbacks = new Set<(error?: Error | null) => void>();

    const failPendingWrites = (reason: string) => {
      const error = new Error(reason);
      const pending = Array.from(pendingWriteCallbacks);
      pendingWriteCallbacks.clear();
      for (const settle of pending) {
        settle(error);
      }
    };

    const duplex = new Duplex({
      read() {
        const pending = readResume;
        if (pending !== undefined) {
          readResume = undefined;
          Deferred.doneUnsafe(pending, Exit.void);
        }
      },
      write(chunk: Buffer | string | Uint8Array, encoding, callback) {
        let settled = false;
        const done = (error?: Error | null) => {
          if (settled) return;
          settled = true;
          pendingWriteCallbacks.delete(done);
          callback(error ?? undefined);
        };

        if (closed) {
          done(
            new Error(`Node stream ${stream.streamId} on '${stream.nodeId}' is already closed.`),
          );
          return;
        }
        pendingWriteCallbacks.add(done);

        const bytes =
          chunk instanceof Uint8Array
            ? chunk
            : Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8");

        const writeAll = Effect.gen(function* () {
          if (bytes.byteLength === 0) {
            return;
          }
          for (let offset = 0; offset < bytes.byteLength; offset += NODE_MAX_FRAME_PAYLOAD_BYTES) {
            const slice = bytes.subarray(
              offset,
              Math.min(bytes.byteLength, offset + NODE_MAX_FRAME_PAYLOAD_BYTES),
            );
            yield* stream.write(slice);
          }
        });

        try {
          run(
            writeAll.pipe(
              logFailure("PairedNodeRuntimeAdapter: duplex write failed"),
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  if (Exit.isSuccess(exit)) {
                    done(null);
                  } else {
                    done(toError(Cause.squash(exit.cause)));
                  }
                }),
              ),
              Effect.ignoreCause,
            ),
          );
        } catch (error) {
          done(toError(error));
        }
      },
      final(callback) {
        closed = true;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          callback();
        };
        try {
          run(
            stream.close().pipe(
              logFailure("PairedNodeRuntimeAdapter: duplex final close failed"),
              Effect.onExit(() => Effect.sync(finish)),
              Effect.ignoreCause,
            ),
          );
        } catch {
          finish();
        }
      },
      destroy(error, callback) {
        closed = true;
        failPendingWrites(
          error?.message ?? `Node stream ${stream.streamId} on '${stream.nodeId}' was destroyed.`,
        );
        const pending = readResume;
        if (pending !== undefined) {
          readResume = undefined;
          Deferred.doneUnsafe(pending, Exit.void);
        }
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          callback(error);
        };
        try {
          run(
            stream.close().pipe(
              logFailure("PairedNodeRuntimeAdapter: duplex destroy close failed"),
              Effect.onExit(() => Effect.sync(finish)),
              Effect.ignoreCause,
            ),
          );
        } catch {
          finish();
        }
      },
    });

    // Pump incoming frames from `stream.incoming` into the `Duplex` readable side with backpressure.
    const pumpIncoming = Effect.gen(function* () {
      for (;;) {
        const taken = yield* Queue.take(stream.incoming).pipe(Effect.exit);
        if (Exit.isFailure(taken)) {
          if (!closed && !duplex.destroyed) {
            if (Cause.isDone(Cause.squash(taken.cause)) || Cause.hasInterruptsOnly(taken.cause)) {
              duplex.push(null);
            } else {
              duplex.destroy(new Error("Paired node stream ended unexpectedly."));
            }
          }
          return;
        }
        if (closed || duplex.destroyed) return;
        const more = duplex.push(Buffer.from(taken.value));
        if (!more && !closed && !duplex.destroyed) {
          const waiter = yield* Deferred.make<void>();
          readResume = waiter;
          yield* Deferred.await(waiter);
        }
      }
    });

    yield* pumpIncoming.pipe(
      logFailure("PairedNodeRuntimeAdapter: duplex read pump failed"),
      Effect.forkScoped,
    );

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true;
        failPendingWrites(
          `Node stream ${stream.streamId} on '${stream.nodeId}' closed by scope release.`,
        );
        const pending = readResume;
        if (pending !== undefined) {
          readResume = undefined;
          Deferred.doneUnsafe(pending, Exit.void);
        }
        if (!duplex.destroyed) {
          duplex.destroy();
        }
      }).pipe(Effect.andThen(stream.close().pipe(Effect.ignore))),
    );

    return duplex;
  });
