import { Duplex } from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import { create, encodeFrame, encodeServer, ServerMessageSchema } from "@sealant/runtime-protocol";
import { Effect, Exit, Layer } from "effect";

import * as SealantRuntimeLayer from "./runtime/layer.js";
import {
  SealantForwardBindingUnsupported,
  SealantRuntime,
  SealantTransport,
} from "./runtime/service.js";

const daemonOpening = (boundSessionId: string | undefined) =>
  new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
      const opened = create(ServerMessageSchema, {
        message: {
          case: "response",
          value: {
            requestId: "req_forward",
            outcome: {
              outcome: {
                case: "ok",
                value: {
                  result: {
                    case: "forwardOpened",
                    value: {
                      channelId: "chan_1",
                      ...(boundSessionId === undefined ? {} : { boundSessionId }),
                    },
                  },
                },
              },
            },
          },
        },
      });
      this.push(encodeFrame(encodeServer(opened)));
    },
  });

const openOn = (daemon: Duplex, ownerSessionId?: string) =>
  Effect.scoped(
    Effect.flatMap(SealantRuntime, (runtime) =>
      runtime
        .openForwardConnection(
          { kind: "unix-socket", socketPath: "/unused" },
          {
            host: "127.0.0.1",
            port: 3000,
            highWaterMarkBytes: 1024,
            ...(ownerSessionId === undefined ? {} : { ownerSessionId }),
          },
        )
        .pipe(
          Effect.map(({ bound }) => bound),
          Effect.exit,
          Effect.map((exit) => ({ exit, droppedBeforeScopeClosed: daemon.destroyed })),
        ),
    ),
  ).pipe(
    Effect.provide(
      SealantRuntimeLayer.layerNoDeps.pipe(
        Layer.provide(Layer.succeed(SealantTransport, { open: () => Effect.succeed(daemon) })),
      ),
    ),
  );

describe("openForwardConnection bound to a session", () => {
  it.effect("opens bound to the session sealantd echoes", () =>
    Effect.gen(function* () {
      const { exit } = yield* openOn(daemonOpening("sess_a"), "sess_a");
      expect(exit).toEqual(Exit.succeed({ kind: "session", daemonSessionId: "sess_a" }));
    }),
  );

  it.effect.each([
    { name: "does not echo it", echo: undefined },
    { name: "echoes another session", echo: "sess_b" },
  ])(
    "fails with SealantForwardBindingUnsupported, and drops the connection at once, when sealantd $name",
    ({ echo }) =>
      Effect.gen(function* () {
        const { exit, droppedBeforeScopeClosed } = yield* openOn(daemonOpening(echo), "sess_a");
        expect(exit).toEqual(
          Exit.fail(new SealantForwardBindingUnsupported({ ownerSessionId: "sess_a" })),
        );
        expect(droppedBeforeScopeClosed).toBe(true);
      }),
  );

  it.effect("opens an unbound forward with no echo", () =>
    Effect.gen(function* () {
      const { exit } = yield* openOn(daemonOpening(undefined));
      expect(exit).toEqual(Exit.succeed({ kind: "port" }));
    }),
  );
});
