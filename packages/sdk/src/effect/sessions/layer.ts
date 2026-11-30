import { Duration, Effect, Layer, Option, Random, Ref, Stream } from "effect";
import type { HttpClient } from "effect/http";
import { Socket } from "effect/socket";

import { CurrentRequestPriority, SealantApiClient } from "../api-client.js";
import { SealantConfig } from "../config.js";
import { currentOwner } from "../context.js";
import { type SealantStreamRefusedError, SealantTransportError, transported } from "../errors.js";
import { SseClient } from "../http.js";
import { attachSession } from "./attach.js";
import {
  Sessions,
  type AttachOptions,
  type OutputOptions,
  type SessionOutputChunk,
} from "./service.js";

const encoder = new TextEncoder();

const toBase64 = (data: Uint8Array | string): string =>
  Buffer.from(typeof data === "string" ? encoder.encode(data) : data).toString("base64");

const fromBase64 = (value: string): Uint8Array => {
  const buffer = Buffer.from(value, "base64");
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
};

/** Cuts in a row with nothing received before `output` fails with the last. */
const OUTPUT_RECONNECTS = 10;
const OUTPUT_RECONNECT_FIRST = Duration.millis(250);
const OUTPUT_RECONNECT_MAX = Duration.seconds(5);

const OUTPUT_ROUTE = { method: "GET", path: "/v1/sessions/:sessionId/output/stream" } as const;

export const make: Effect.Effect<
  Sessions["Service"],
  never,
  SealantApiClient | SseClient | SealantConfig | Socket.WebSocketConstructor
> = Effect.gen(function* () {
  const client = yield* SealantApiClient;
  const sse = yield* SseClient;
  const config = yield* SealantConfig;
  const makeWebSocket = yield* Socket.WebSocketConstructor;
  const owner = currentOwner.pipe(Effect.provideService(SealantConfig, config));
  const interactive = Effect.provideService(CurrentRequestPriority, "interactive");

  const open = Effect.fnUntraced(function* (request: Parameters<Sessions["Service"]["open"]>[0]) {
    const ownerUserId = yield* owner;
    return yield* client.sessions
      .createSession({ payload: { ...request, ownerUserId }, headers: {} })
      .pipe(transported("Sessions.open"));
  });

  const openAsUser = Effect.fnUntraced(function* (
    request: Parameters<Sessions["Service"]["openAsUser"]>[0],
  ) {
    const ownerUserId = yield* owner;
    return yield* client.sessions
      .createSessionAsUser({ payload: { ...request, ownerUserId }, headers: {} })
      .pipe(transported("Sessions.openAsUser"));
  });

  const get = Effect.fnUntraced(function* (sessionId: string) {
    const ownerUserId = yield* owner;
    return yield* client.sessions
      .getSession({ params: { sessionId }, headers: {}, query: { ownerUserId } })
      .pipe(transported("Sessions.get"));
  });

  const list = Effect.fnUntraced(function* (
    query: Parameters<Sessions["Service"]["list"]>[0] = {},
  ) {
    const ownerUserId = yield* owner;
    return yield* client.sessions
      .listSessions({ query: { ...query, ownerUserId }, headers: {} })
      .pipe(transported("Sessions.list"));
  });

  const write = Effect.fnUntraced(function* (sessionId: string, data: Uint8Array | string) {
    const ownerUserId = yield* owner;
    yield* client.sessions
      .sendSessionInput({
        params: { sessionId },
        headers: {},
        payload: { ownerUserId, dataBase64: toBase64(data) },
      })
      .pipe(interactive, transported("Sessions.write"));
  });

  const resize = Effect.fnUntraced(function* (sessionId: string, cols: number, rows: number) {
    const ownerUserId = yield* owner;
    yield* client.sessions
      .resizeSession({ params: { sessionId }, headers: {}, payload: { ownerUserId, cols, rows } })
      .pipe(interactive, transported("Sessions.resize"));
  });

  const signal = Effect.fnUntraced(function* (sessionId: string, number: number) {
    const ownerUserId = yield* owner;
    yield* client.sessions
      .signalSession({
        params: { sessionId },
        headers: {},
        payload: { ownerUserId, signal: number },
      })
      .pipe(interactive, transported("Sessions.signal"));
  });

  const close = Effect.fnUntraced(function* (sessionId: string) {
    const ownerUserId = yield* owner;
    return yield* client.sessions
      .closeSession({ params: { sessionId }, headers: {}, payload: { ownerUserId } })
      .pipe(interactive, transported("Sessions.close"));
  });

  const output = (sessionId: string, options: OutputOptions = {}) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const ownerUserId = yield* owner;
        // The next sequence the consumer has not been given: what a reconnect asks for.
        const next = yield* Ref.make(options.fromSequence ?? 0n);
        const cuts = yield* Ref.make(0);
        const ended = yield* Ref.make(false);

        const connection = Stream.unwrap(
          Effect.map(Ref.get(next), (from) =>
            sse.connect({
              route: OUTPUT_ROUTE,
              span: "sealant.sdk.sessions.output_stream",
              path: `/v1/sessions/${encodeURIComponent(sessionId)}/output/stream`,
              query: { fromSequence: from.toString(), ownerUserId },
            }),
          ),
        );

        // A chunk past the one asked for says the records between are gone.
        const deliver = (chunk: SessionOutputChunk) =>
          Effect.gen(function* () {
            const wanted = yield* Ref.get(next);
            // Replayed after a reconnect but already delivered: once is enough.
            if (chunk.sequence < wanted) return Option.none<SessionOutputChunk>();
            yield* Ref.set(next, chunk.sequence + 1n);
            yield* Ref.set(cuts, 0);
            return Option.some(chunk.sequence > wanted ? { ...chunk, skippedFrom: wanted } : chunk);
          });

        const following: Stream.Stream<
          SessionOutputChunk,
          SealantStreamRefusedError | SealantTransportError
        > = connection.pipe(
          // `end` is the only sign the session ended: a body that stops without it was cut.
          Stream.takeUntil((event) => event.event === "end"),
          Stream.tap((event) => (event.event === "end" ? Ref.set(ended, true) : Effect.void)),
          Stream.filter((event) => event.event === "output" && event.id !== undefined),
          Stream.map(
            (event): SessionOutputChunk => ({
              sequence: BigInt(event.id ?? "0"),
              data: fromBase64(event.data),
            }),
          ),
          Stream.mapEffect(deliver),
          Stream.filter(Option.isSome),
          Stream.map((chunk) => chunk.value),
          Stream.catchTag("SealantTransportError", () => Stream.empty),
          Stream.concat(
            Stream.unwrap(Effect.map(Ref.get(ended), (done) => (done ? Stream.empty : reconnect))),
          ),
        );
        const reconnect: Stream.Stream<
          SessionOutputChunk,
          SealantStreamRefusedError | SealantTransportError
        > = Stream.unwrap(
          Effect.gen(function* () {
            const attempt = yield* Ref.getAndUpdate(cuts, (n) => n + 1);
            if (attempt >= OUTPUT_RECONNECTS) {
              return Stream.fail(
                new SealantTransportError({
                  operation: "Sessions.output",
                  message: `The output stream of session ${sessionId} was cut ${String(attempt)} times in a row without output.`,
                  cause: undefined,
                }),
              );
            }
            const factor = yield* Random.nextBetween(0.8, 1.2);
            yield* Effect.sleep(
              Duration.times(
                Duration.min(
                  Duration.times(OUTPUT_RECONNECT_FIRST, 2 ** attempt),
                  OUTPUT_RECONNECT_MAX,
                ),
                factor,
              ),
            );
            return following;
          }),
        );
        return following;
      }),
    );

  const attach = Effect.fn("sealant.sdk.open_attach_socket")(function* (
    sessionId: string,
    options: AttachOptions = {},
  ) {
    const ownerUserId = options.ownerUserId ?? (yield* owner);
    return yield* attachSession({
      baseUrl: config.baseUrl,
      sessionId,
      ownerUserId,
      fromSequence: options.fromSequence ?? 0n,
      token: options.accessToken ?? Option.getOrUndefined(config.apiKey),
    }).pipe(Effect.provideService(Socket.WebSocketConstructor, makeWebSocket));
  });

  return Sessions.of({
    open,
    openAsUser,
    get,
    list,
    write,
    resize,
    signal,
    close,
    output,
    attach,
  });
});

export const layerNoDeps: Layer.Layer<
  Sessions,
  never,
  SealantApiClient | SseClient | SealantConfig | Socket.WebSocketConstructor
> = Layer.effect(Sessions, make);

export const layer: Layer.Layer<
  Sessions,
  never,
  SealantConfig | HttpClient.HttpClient | Socket.WebSocketConstructor
> = layerNoDeps.pipe(Layer.provide([SealantApiClient.layer, SseClient.layer]));
