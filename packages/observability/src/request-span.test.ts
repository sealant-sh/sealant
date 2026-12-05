import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Stream, Tracer } from "effect";
import { HttpClient, HttpRouter, HttpServerResponse } from "effect/http";

import { linkedToRequest, requestOpened } from "./request-span.js";
import { sentryShapedTracer } from "./sentry-span.js";

/** A span as it was exported: what it held when it ended, as Effect's OTLP exporter records it. */
interface Exported {
  readonly name: string;
  readonly kind: Tracer.SpanKind;
  readonly traceId: string;
  readonly spanId: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly links: ReadonlyArray<Tracer.SpanLink>;
  readonly attributes: ReadonlyMap<string, unknown>;
}

/** An exporting tracer, shaped as sealant's is, that keeps each span as it is exported. */
const exportingTracer = () => {
  const exported: Exported[] = [];
  const recording = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        exported.push({
          name: span.name,
          kind: span.kind,
          traceId: span.traceId,
          spanId: span.spanId,
          parent: span.parent,
          links: [...span.links],
          attributes: new Map(span.attributes),
        });
      };
      return span;
    },
  });
  return { exported, tracer: sentryShapedTracer(recording) };
};

/**
 * An event stream that stays open after its headers: its request opens it, sends three events,
 * and ends with a span of its own (holding one beneath it) as the stream finishes.
 */
const streamRoute = HttpRouter.use((router) =>
  router.add(
    "GET",
    "/v1/streams/:streamId",
    Effect.gen(function* () {
      const opened = yield* requestOpened(200);
      const ended = Effect.withSpan(
        Effect.withSpan(Effect.void, "sealant.test.flush_stream"),
        "sealant.test.end_stream",
      ).pipe(linkedToRequest(opened));
      const body = Stream.make("one", "two", "three").pipe(
        Stream.tap(() => Effect.sleep("5 millis")),
        Stream.map((event) => `data: ${event}\n\n`),
        Stream.onExit(() => ended),
        Stream.encodeText,
      );
      return HttpServerResponse.stream(body, { contentType: "text/event-stream" });
    }),
  ),
);

describe("a request that stays open as a stream", () => {
  it.live(
    "ends its span once, when the stream is set up, and links the stream's own trace to it",
    () =>
      Effect.gen(function* () {
        const { exported, tracer } = exportingTracer();
        // A real Node server: Effect's request tracer ends a request's span only once its body has
        // been written to the socket, so without `requestOpened` the span outlives the stream.
        const server = HttpRouter.serve(streamRoute, { disableLogger: true }).pipe(
          Layer.provide(Layer.succeed(Tracer.Tracer, tracer)),
          Layer.provideMerge(NodeHttpServer.layerTest),
        );
        const text = yield* Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const response = yield* client.get("/v1/streams/str_1?token=secret");
          return yield* response.text;
        }).pipe(Effect.provide(server));
        expect(text).toBe("data: one\n\ndata: two\n\ndata: three\n\n");

        // The request's span went out before anything the stream did, and only once: Effect's tracer
        // ending it again when the body finished exported nothing.
        expect(exported.map((span) => span.name)).toEqual([
          "GET /v1/streams/:streamId",
          "sealant.test.flush_stream",
          "sealant.test.end_stream",
        ]);
        const [request, flush, end] = exported;
        if (request === undefined || flush === undefined || end === undefined) {
          throw new Error("expected three spans");
        }
        expect(request.kind).toBe("server");
        expect(Object.fromEntries(request.attributes)).toMatchObject({
          "http.response.status_code": 200,
          "url.path": "/v1/streams/str_1",
          "sealant.stream_id": "str_1",
        });
        // The bearer a browser stream carries in its query is never recorded.
        expect(
          [...request.attributes.values()].some((value) => String(value).includes("secret")),
        ).toBe(false);

        // The stream's end is a trace of its own, linked to the request; what it holds is not linked.
        expect(Option.isNone(end.parent)).toBe(true);
        expect(end.traceId).not.toBe(request.traceId);
        expect(end.links.map((link) => [link.span.spanId, link.attributes])).toEqual([
          [request.spanId, { "sealant.link": "request" }],
        ]);
        expect(Option.map(flush.parent, (parent) => parent.spanId)).toEqual(
          Option.some(end.spanId),
        );
        expect(flush.links).toEqual([]);
      }),
  );
});
