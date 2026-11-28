/**
 * A request whose response stays open once it is set up: an event stream after its headers, a
 * socket after its upgrade. Effect's request tracer ends the request's span when the response is
 * fully written, which for these is when the client goes away, so one span (and every span the
 * stream makes) would stay open for the connection's life.
 *
 * {@link requestOpened} ends the request's span when the stream is set up instead, and
 * {@link linkedToRequest} runs what the connection does afterwards outside the request's trace: each
 * trace that work starts (a terminal input frame's daemon call, the stream's end) is a short one of
 * its own, linked to the request.
 */
import { Clock, Context, Effect, Exit, Option, Tracer } from "effect";
import { HttpServerRequest } from "effect/http";

/**
 * End the current request's span now, as answered with `status`, and answer it for later work to
 * link to. Call it in the route's handler once the stream is set up, outside any span of the
 * handler's own. Answers `undefined`, ending nothing, when the request is not traced.
 *
 * The span ends with the attributes Sentry names and describes it by (method, path, status, user
 * agent); Effect's tracer, which adds the rest when the response ends, finds it ended and leaves
 * it. The full URL is never recorded: a browser stream carries its bearer as `?token=`.
 */
export const requestOpened = (
  status: number,
): Effect.Effect<Tracer.Span | undefined, never, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const span = yield* Effect.serviceOption(Tracer.ParentSpan);
    if (Option.isNone(span)) return undefined;
    const request = span.value;
    // An external span (a caller's, from its headers) has no status: this process never ends it.
    if (!("status" in request) || request.kind !== "server" || "endTime" in request.status) {
      return undefined;
    }
    const incoming = yield* HttpServerRequest.HttpServerRequest;
    if (request.sampled) {
      request.attribute("http.request.method", incoming.method);
      const url = HttpServerRequest.toURL(incoming);
      if (Option.isSome(url)) {
        request.attribute("url.path", url.value.pathname);
        request.attribute("url.scheme", url.value.protocol.replace(/:$/, ""));
      }
      const userAgent = incoming.headers["user-agent"];
      if (userAgent !== undefined) request.attribute("user_agent.original", userAgent);
      request.attribute("http.response.status_code", status);
    }
    request.end(yield* Clock.currentTimeNanos, Exit.void);
    return request;
  });

/**
 * `tracer`, linking every span it starts without a parent to `request`: the root of each trace the
 * work starts points back at the request it serves.
 */
const linkingTracer = (tracer: Tracer.Tracer, request: Tracer.AnySpan): Tracer.Tracer =>
  Tracer.make({
    ...tracer,
    span: (options) =>
      tracer.span(
        options.root || Option.isNone(options.parent)
          ? {
              ...options,
              links: [
                ...options.links,
                { span: request, attributes: { "sealant.link": "request" } },
              ],
            }
          : options,
      ),
  });

/** `context` with no current span: what runs in it starts traces of its own. */
const withoutParentSpan = <R>(context: Context.Context<R>): Context.Context<R> => {
  const services = new Map(context.mapUnsafe);
  services.delete(Tracer.ParentSpan.key);
  return Context.makeUnsafe<R>(services);
};

/**
 * `effect` as work a connection does after its request opened ({@link requestOpened}): outside the
 * request's trace, so nothing it does hangs off the ended request, and with each trace it starts
 * linked to `request`. With no `request` (the request was not traced) it only leaves the trace.
 */
export const linkedToRequest =
  (request: Tracer.AnySpan | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    const detached = Effect.updateContext(effect, withoutParentSpan<R>);
    if (request === undefined) return detached;
    return Effect.flatMap(Effect.tracer, (tracer) =>
      Effect.withTracer(detached, linkingTracer(tracer, request)),
    );
  };
