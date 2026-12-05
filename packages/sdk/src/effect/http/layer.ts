import { Duration, Effect, Layer, Stream } from "effect";
import { Sse } from "effect/encoding";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

import * as SealantApiClientLayer from "../api-client/layer.js";
import { HostRequestPriority } from "../api-client/service.js";
import { SealantConfig } from "../config/service.js";
import { SealantStreamRefusedError, SealantTransportError } from "../errors.js";
import { traceCall } from "../trace.js";
import {
  SSE_IDLE_TIMEOUT,
  SseClient,
  type SseClientShape,
  type SseConnectionError,
  type SseConnectOptions,
} from "./service.js";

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
      HttpClient.mapRequestEffect(SealantApiClientLayer.authorize(config, host)),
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

export const layer: Layer.Layer<SseClient, never, SealantConfig | HttpClient.HttpClient> =
  Layer.effect(SseClient, make);
