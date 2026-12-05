import { Clock, Duration, Effect, Layer, Option, Random, Ref, Schema, Stream } from "effect";
import type { Sse } from "effect/encoding";
import type { HttpClient } from "effect/http";
import { Socket } from "effect/socket";

import * as SealantApiClientLayer from "../api-client/layer.js";
import { CurrentRequestPriority, SealantApiClient } from "../api-client/service.js";
import { SealantConfig } from "../config/service.js";
import { currentOwner } from "../context.js";
import { type SealantStreamRefusedError, SealantTransportError, transported } from "../errors.js";
import * as SseClientLayer from "../http/layer.js";
import { SseClient } from "../http/service.js";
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

/**
 * Cuts in a row with nothing received before `output` fails with the last. A connection that
 * stayed open for {@link HEALTHY_CONNECTION} starts the count again.
 */
const OUTPUT_RECONNECTS = 10;
const OUTPUT_RECONNECT_FIRST = Duration.millis(250);
const OUTPUT_RECONNECT_MAX = Duration.seconds(5);

/**
 * A connection open this long before it was cut was healthy: the cut is the network's or a
 * proxy's, not a sign the stream cannot be read, and the count of cuts in a row starts again.
 */
const HEALTHY_CONNECTION = Duration.seconds(30);

/** A `skipped` event's data: records `from`..`to`-1 are gone. */
const decodeSkipped = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ from: Schema.String, to: Schema.String })),
);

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
        // Where output the server said is gone (`skipped`) began, until a chunk or the end says so.
        const skipped = yield* Ref.make<bigint | undefined>(undefined);
        const cuts = yield* Ref.make(0);
        const ended = yield* Ref.make(false);
        // When the connection being read answered, for telling a cut after a healthy stretch from
        // one that failed at once.
        const openedAt = yield* Ref.make<number | undefined>(undefined);

        const connection = Stream.unwrap(
          Effect.map(Ref.get(next), (from) =>
            sse.connect({
              route: OUTPUT_ROUTE,
              span: "sealant.sdk.sessions.output_stream",
              path: `/v1/sessions/${encodeURIComponent(sessionId)}/output/stream`,
              query: { fromSequence: from.toString(), ownerUserId },
              onOpen: Effect.flatMap(Clock.currentTimeMillis, (now) => Ref.set(openedAt, now)),
            }),
          ),
        );

        /** A record: dropped when already delivered, else carrying where any skipped run began. */
        const deliver = (sequence: bigint, data: Uint8Array) =>
          Effect.gen(function* () {
            const wanted = yield* Ref.get(next);
            // Replayed after a reconnect but already delivered: once is enough.
            if (sequence < wanted) return [];
            yield* Ref.set(next, sequence + 1n);
            yield* Ref.set(cuts, 0);
            const from = yield* Ref.getAndSet(skipped, undefined);
            const skippedFrom = from ?? (sequence > wanted ? wanted : undefined);
            return [
              skippedFrom === undefined ? { sequence, data } : { sequence, data, skippedFrom },
            ];
          });

        /** Records `from`..`to`-1 are gone: the next chunk, or the end, says so. */
        const skip = (to: bigint) =>
          Effect.gen(function* () {
            const wanted = yield* Ref.get(next);
            if (to <= wanted) return [];
            yield* Ref.set(next, to);
            yield* Ref.set(cuts, 0);
            yield* Ref.update(skipped, (from) => from ?? wanted);
            return [];
          });

        /**
         * The session ended. Output skipped just before it gets a chunk of its own: no bytes, at
         * the sequence after the skipped ones, so a reader that counts sequences sees the gap.
         */
        const end = Effect.gen(function* () {
          yield* Ref.set(ended, true);
          const from = yield* Ref.getAndSet(skipped, undefined);
          if (from === undefined) return [];
          return [{ sequence: yield* Ref.get(next), data: new Uint8Array(0), skippedFrom: from }];
        });

        const toChunks = (event: Sse.Event): Effect.Effect<ReadonlyArray<SessionOutputChunk>> => {
          if (event.event === "end") return end;
          if (event.event === "output" && event.id !== undefined) {
            return deliver(BigInt(event.id), fromBase64(event.data));
          }
          if (event.event === "skipped") {
            const range = decodeSkipped(event.data);
            return Option.isSome(range) ? skip(BigInt(range.value.to)) : Effect.succeed([]);
          }
          return Effect.succeed([]);
        };

        const following: Stream.Stream<
          SessionOutputChunk,
          SealantStreamRefusedError | SealantTransportError
        > = connection.pipe(
          // `end` is the only sign the session ended: a body that stops without it was cut.
          Stream.takeUntil((event) => event.event === "end"),
          Stream.mapEffect(toChunks),
          Stream.flattenIterable,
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
            // A connection that stayed open a while was healthy whatever cut it (a proxy that
            // closes idle streams, a deploy): only cuts in quick succession count to the limit.
            const opened = yield* Ref.getAndSet(openedAt, undefined);
            const now = yield* Clock.currentTimeMillis;
            if (opened !== undefined && now - opened >= Duration.toMillis(HEALTHY_CONNECTION)) {
              yield* Ref.set(cuts, 0);
            }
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
      maxReconnects: options.maxReconnects,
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
> = layerNoDeps.pipe(Layer.provide([SealantApiClientLayer.layer, SseClientLayer.layer]));
