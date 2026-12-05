import { Duplex } from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import { TracingOffLayer } from "@sealant/observability";
import {
  create,
  encodeFrame,
  encodeServer,
  HealthReportSchema,
  ServerMessageSchema,
} from "@sealant/runtime-protocol";
import { Effect, Layer, Tracer } from "effect";

import * as SealantRuntimeLayer from "./runtime/layer.js";
import { SealantRuntime, SealantTransport } from "./runtime/service.js";

const TRACEPARENT = /00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]/;

/** A daemon that keeps every frame the client sends and answers each with a health report. */
const healthyDaemon = () => {
  const sent: string[] = [];
  let requests = 0;
  const duplex = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      callback();
      sent.push(Buffer.from(chunk).toString("latin1"));
      requests += 1;
      const answer = create(ServerMessageSchema, {
        message: {
          case: "response",
          value: {
            requestId: `req_client_${requests}`,
            outcome: {
              outcome: {
                case: "ok",
                value: {
                  result: { case: "health", value: create(HealthReportSchema, {}) },
                },
              },
            },
          },
        },
      });
      this.push(encodeFrame(encodeServer(answer)));
    },
  });
  return { duplex, sent };
};

/** A tracer whose spans leave the process (any tracer but Effect's in-memory native one). */
const exportingTracer = Tracer.make({ span: (options) => Tracer.nativeTracer.span(options) });

/** One `health` request made in a span, under `observability`; the frames the daemon was sent. */
const healthRequest = (observability: Layer.Layer<never>) =>
  Effect.gen(function* () {
    const daemon = healthyDaemon();
    const traceId = yield* Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* SealantRuntime;
        const session = yield* runtime.connect({ kind: "unix-socket", socketPath: "/unused" });
        yield* session.health;
        const span = yield* Effect.currentParentSpan;
        return span.traceId;
      }).pipe(Effect.withSpan("sealant.test.request")),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          SealantRuntimeLayer.layerNoDeps.pipe(
            Layer.provide(
              Layer.succeed(SealantTransport, { open: () => Effect.succeed(daemon.duplex) }),
            ),
          ),
          observability,
          Layer.succeed(Tracer.Tracer, exportingTracer),
        ),
      ),
    );
    return { traceId, sent: daemon.sent.join("") };
  });

describe("a request to sealantd", () => {
  it.effect("carries the calling fiber's trace context while telemetry is on", () =>
    Effect.gen(function* () {
      const { traceId, sent } = yield* healthRequest(Layer.empty);
      expect(sent).toMatch(TRACEPARENT);
      expect(sent).toContain(traceId);
    }),
  );

  it.effect("carries no trace context with telemetry off", () =>
    Effect.gen(function* () {
      const { sent } = yield* healthRequest(TracingOffLayer);
      expect(sent).not.toMatch(TRACEPARENT);
    }),
  );
});
