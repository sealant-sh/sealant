/**
 * Server-Sent Events from the control plane's raw streaming routes (`GET /v1/events`, a session's
 * output stream), which the schema-derived `HttpApi` cannot describe. One connection is one
 * `Stream` of SSE events that ends when the body ends: reconnecting, and deciding what a reconnect
 * resumes from, belong to the caller, which knows its cursor.
 *
 * A request carries the same headers as every contract call (priority, trace, API key) and goes
 * through the same `HttpClient`, but not the retry middleware: a stream reconnects itself.
 *
 * Every route sends a `: ping` comment every 15 seconds, so a body that sends nothing for
 * {@link SSE_IDLE_TIMEOUT} is a connection that died without closing (a laptop that slept, a NAT or
 * proxy that dropped it): it fails as cut, and the caller reconnects, instead of waiting forever.
 */
import { Duration, Context, Effect, Layer, Stream } from "effect";
import { Sse } from "effect/encoding";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

import { authorize, HostRequestPriority } from "./api-client.js";
import { SealantConfig } from "./config.js";
import { SealantStreamRefusedError, SealantTransportError } from "./errors.js";
import { traceCall } from "./trace.js";

/** What one stream connection fails with. */
export type SseConnectionError = SealantTransportError | SealantStreamRefusedError;

export interface SseConnectOptions {
  /** The route, for errors and spans: `GET /v1/events`. */
  readonly route: { readonly method: "GET"; readonly path: string };
  /** The span that opening the connection makes, e.g. `sealant.sdk.events.stream`. */
  readonly span: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string | undefined>>;
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * How long the body may send nothing, not even a keep-alive comment, before the connection is
   * taken for dead and fails with `SealantTransportError`. Default {@link SSE_IDLE_TIMEOUT}.
   */
  readonly idleTimeout?: Duration.Input;
  /** Runs once the server has answered with an event stream, before its first event. */
  readonly onOpen?: Effect.Effect<void>;
}

/**
 * The default {@link SseConnectOptions.idleTimeout}: three of the control plane's 15-second
 * keep-alive comments missed in a row.
 */
export const SSE_IDLE_TIMEOUT = Duration.seconds(45);

export interface SseClientShape {
  /**
   * One connection's events, ending when the body ends. A refusal a retry cannot change (4xx other
   * than 408 and 429) fails with `SealantStreamRefusedError`; anything else with
   * `SealantTransportError`, which a caller may reconnect after.
   */
  readonly connect: (options: SseConnectOptions) => Stream.Stream<Sse.Event, SseConnectionError>;
}

/** Statuses after which asking again could get another answer. */
const mayChange = (status: number): boolean => status === 408 || status === 429 || status >= 500;

const refusal = (
  options: SseConnectOptions,
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<never, SseConnectionError> =>
  Effect.flatMap(
    response.text.pipe(Effect.orElseSucceed(() => "")),
    (body): Effect.Effect<never, SseConnectionError> => {
      const stream = `${options.route.method} ${options.route.path}`;
      const message = `${stream} answered ${response.status}${body.length > 0 ? `: ${body.slice(0, 200)}` : ""}`;
      return mayChange(response.status)
        ? Effect.fail(
            new SealantTransportError({
              operation: stream,
              message,
              status: response.status,
              cause: undefined,
            }),
          )
        : Effect.fail(new SealantStreamRefusedError({ stream, status: response.status, message }));
    },
  );

const make: Effect.Effect<SseClientShape, never, SealantConfig | HttpClient.HttpClient> =
  Effect.gen(function* () {
    const config = yield* SealantConfig;
    const host = yield* HostRequestPriority;
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequestEffect(authorize(config, host)),
    );

    const connect = (options: SseConnectOptions): Stream.Stream<Sse.Event, SseConnectionError> => {
      const stream = `${options.route.method} ${options.route.path}`;
      const url = new URL(options.path, config.baseUrl);
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined) url.searchParams.set(key, value);
      }
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeaders({ accept: "text/event-stream", ...options.headers }),
      );
      const open = traceCall(options.span, {}, client.execute(request), options.route).pipe(
        Effect.mapError(
          (cause) =>
            new SealantTransportError({
              operation: stream,
              message: `${stream} could not be opened: ${cause.message}`,
              cause,
            }),
        ),
        Effect.flatMap((response) => {
          if (response.status < 200 || response.status >= 300) return refusal(options, response);
          // A server that answers this route with anything but an event stream does not serve it.
          const type = response.headers["content-type"] ?? "";
          if (!type.startsWith("text/event-stream")) {
            return Effect.fail(
              new SealantStreamRefusedError({
                stream,
                status: response.status,
                message: `${stream} answered ${response.status} with ${type.length > 0 ? type : "no content type"}, not an event stream`,
              }),
            );
          }
          return Effect.succeed(response);
        }),
      );
      const idleTimeout = options.idleTimeout ?? SSE_IDLE_TIMEOUT;
      const idle = () =>
        Stream.fail(
          new SealantTransportError({
            operation: stream,
            message: `${stream} sent nothing for ${Duration.format(Duration.fromInputUnsafe(idleTimeout))}; the connection is taken for dead.`,
            cause: undefined,
          }),
        );
      const onOpen = options.onOpen;
      const body = Effect.map(
        onOpen === undefined ? open : Effect.tap(open, () => onOpen),
        // Timed per read of the body, so a keep-alive comment counts as much as an event.
        (response) =>
          response.stream.pipe(Stream.timeoutOrElse({ duration: idleTimeout, orElse: idle })),
      );
      return Stream.unwrap(body).pipe(
        Stream.decodeText(),
        Stream.pipeThroughChannel(Sse.decode()),
        Stream.mapError((cause): SseConnectionError => {
          if (cause instanceof SealantTransportError || cause instanceof SealantStreamRefusedError)
            return cause;
          return new SealantTransportError({
            operation: stream,
            message: `${stream} was cut: ${
              Sse.Retry.is(cause) ? "the server asked for a reconnect" : cause.message
            }`,
            cause,
          });
        }),
      );
    };

    return { connect };
  });

/** The SSE client the streaming services share, over the root's `HttpClient`. */
export class SseClient extends Context.Service<SseClient, SseClientShape>()(
  "@sealant/sdk/SseClient",
) {
  static readonly layer: Layer.Layer<SseClient, never, SealantConfig | HttpClient.HttpClient> =
    Layer.effect(SseClient, make);
}
