import { Duplex } from "node:stream";

import { create, encodeFrame, encodeServer, ServerMessageSchema } from "@sealant/runtime-protocol";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { SealantControlError, SealantRuntime, SealantTransport } from "./runtime/service.js";
import * as SealantRuntimeLayer from "./runtime/layer.js";

/** A daemon that answers the client's first request with a control error. */
const daemonRefusing = (error: { readonly code: number; readonly message: string }) =>
  new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
      const refused = create(ServerMessageSchema, {
        message: {
          case: "response",
          value: {
            requestId: "req_client_1",
            outcome: { outcome: { case: "error", value: error } },
          },
        },
      });
      this.push(encodeFrame(encodeServer(refused)));
    },
  });

describe("a control error from sealantd", () => {
  it("fails the request with SealantControlError carrying the daemon's code", async () => {
    const daemon = daemonRefusing({ code: 42, message: "not today" });
    const error = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* SealantRuntime;
          const session = yield* runtime.connect({ kind: "unix-socket", socketPath: "/unused" });
          return yield* Effect.flip(session.health);
        }),
      ).pipe(
        Effect.provide(
          SealantRuntimeLayer.layerNoDeps.pipe(
            Layer.provide(Layer.succeed(SealantTransport, { open: () => Effect.succeed(daemon) })),
          ),
        ),
      ),
    );

    // The client's rejection reaches the mapper inside Effect's `UnknownError` wrapper; unwrapped,
    // it is classified as the daemon's error rather than an unexpected one.
    expect(error).toEqual(
      new SealantControlError({ operation: "health", code: 42, message: "not today" }),
    );
  });
});
