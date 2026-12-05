import { Duplex } from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import * as SealantRuntimeLayer from "./runtime/layer.js";
import { SealantRuntime, SealantTransport, TransportError } from "./runtime/service.js";

const droppedAfterFirstRequest = () =>
  new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
      setImmediate(() => this.destroy());
    },
  });

const runtimeOver = (open: () => Duplex) =>
  SealantRuntimeLayer.layerNoDeps.pipe(
    Layer.provide(Layer.succeed(SealantTransport, { open: () => Effect.sync(open) })),
  );

describe("a control connection lost mid-request", () => {
  it.effect("fails the request with a TransportError", () =>
    Effect.gen(function* () {
      const error = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* SealantRuntime;
          const daemon = yield* runtime.connect({ kind: "unix-socket", socketPath: "/unused" });
          return yield* Effect.flip(daemon.openForward(3000, "127.0.0.1", "tcp"));
        }),
      ).pipe(Effect.provide(runtimeOver(droppedAfterFirstRequest)));
      expect(error).toBeInstanceOf(TransportError);
    }),
  );
});
