import { controlPlaneEventSchema, type ControlPlaneEvent } from "@sealant/api-contracts";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Layer,
  Queue,
  Random,
  Ref,
  Schema,
  Stream,
} from "effect";
import type { HttpClient } from "effect/http";

import { SealantConfig } from "../config/service.js";
import { currentOwner } from "../context.js";
import type { SealantStreamRefusedError } from "../errors.js";
import { SseClient } from "../http/service.js";
import { SealantEvents, type EventFilter, type WakeOptions, type Wakeups } from "./service.js";
import * as SseClientLayer from "../http/layer.js";

/** The first reconnect waits this long; each cut in a row doubles it, up to the cap. */
const RECONNECT_FIRST = Duration.millis(250);
const RECONNECT_MAX = Duration.seconds(30);

/** How long `watch` waits for its subscription before the caller's first read. */
const SUBSCRIBE_WAIT = Duration.seconds(2);

/**
 * While changes are pushed, a waiter still reads this often: a wait never hangs on one event that
 * did not arrive.
 */
const SAFETY_INTERVAL = Duration.seconds(30);

/** The delay before reconnect number `attempt` (from 0): doubling, capped, scaled by 0.8–1.2. */
const reconnectDelay = (attempt: number): Effect.Effect<Duration.Duration> =>
  Effect.map(Random.nextBetween(0.8, 1.2), (factor) =>
    Duration.times(
      Duration.min(Duration.times(RECONNECT_FIRST, 2 ** Math.min(attempt, 16)), RECONNECT_MAX),
      factor,
    ),
  );

const decodeEvent = Schema.decodeUnknownResult(Schema.fromJsonString(controlPlaneEventSchema));

const ROUTE = { method: "GET", path: "/v1/events" } as const;

/**
 * What `follow` reports besides events: a connection was cut, and nothing is pushed until the
 * next `subscribed`.
 */
interface FollowHooks {
  readonly onCut: Effect.Effect<void>;
}

export const make: Effect.Effect<SealantEvents["Service"], never, SseClient | SealantConfig> =
  Effect.gen(function* () {
    const sse = yield* SseClient;
    const config = yield* SealantConfig;

    /** One connection's events, ending with its body. */
    const connection = (ownerUserId: string, filter: EventFilter) =>
      sse
        .connect({
          route: ROUTE,
          span: "sealant.sdk.events.stream",
          path: ROUTE.path,
          query: {
            ownerUserId,
            workspaceId: filter.workspaceId,
            runId: filter.runId,
            sessionId: filter.sessionId,
          },
        })
        .pipe(
          // A newer control plane may send event types this SDK does not know: skip them.
          Stream.filterMap((event) => decodeEvent(event.data)),
        );

    const follow = (
      filter: EventFilter,
      hooks: FollowHooks,
    ): Stream.Stream<ControlPlaneEvent, SealantStreamRefusedError> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const ownerUserId = filter.ownerUserId ?? (yield* currentOwner);
          const cuts = yield* Ref.make(0);
          const reconnect: Stream.Stream<ControlPlaneEvent, SealantStreamRefusedError> =
            Stream.unwrap(
              Effect.gen(function* () {
                yield* hooks.onCut;
                const attempt = yield* Ref.getAndUpdate(cuts, (n) => n + 1);
                yield* Effect.sleep(yield* reconnectDelay(attempt));
                return connected;
              }),
            );
          // A body that ends, or a connection that fails in a way asking again could change, is a
          // cut: reconnect. Only a refusal ends the stream.
          const connected: Stream.Stream<ControlPlaneEvent, SealantStreamRefusedError> = connection(
            ownerUserId,
            filter,
          ).pipe(
            Stream.tap(() => Ref.set(cuts, 0)),
            Stream.catchTag("SealantTransportError", () => Stream.empty),
            Stream.concat(Stream.suspend(() => reconnect)),
          );
          return connected;
        }).pipe(Effect.provideService(SealantConfig, config)),
      );

    const stream = (filter: EventFilter = {}) => follow(filter, { onCut: Effect.void });

    const watch = Effect.fn("sealant.sdk.watch_events")(function* (filter: EventFilter = {}) {
      // Coalesced: a waiter needs to know that something changed since it last read, not what.
      const wakes = yield* Queue.sliding<void>(1);
      const pushed = yield* Ref.make(false);
      const settled = yield* Deferred.make<void>();

      const onEvent = (event: ControlPlaneEvent) =>
        Effect.gen(function* () {
          // Woken first: the first `subscribed` settles the wait below, which then drops this
          // wake, since the caller reads after it anyway.
          yield* Queue.offer(wakes, undefined);
          if (event.type === "resync") {
            // `listen-lost`: the control plane delivers nothing until `listen-resumed`.
            yield* Ref.set(pushed, event.reason !== "listen-lost");
            if (event.reason === "subscribed") yield* Deferred.succeed(settled, undefined);
          }
        });

      // A cut before the first subscription settles the wait for it too: the caller reads on its
      // poll until a reconnect subscribes, and that `subscribed` wakes it.
      const unpushed = Effect.andThen(Ref.set(pushed, false), Deferred.succeed(settled, undefined));
      yield* follow(filter, { onCut: unpushed }).pipe(
        Stream.runForEach(onEvent),
        // Refused (an older control plane, a key that may not read events): no push channel, so
        // every wait reads on its `poll`. Nothing to report: the wait still works.
        Effect.catchTag("SealantStreamRefusedError", () => unpushed),
        // Anything else that ends the follower (a defect) leaves the waits on their `poll` too,
        // never on a push channel that is gone. Logged, since nothing else will say so.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("Sealant event push stopped; waits read on their poll", cause).pipe(
                Effect.andThen(unpushed),
              ),
        ),
        Effect.forkScoped,
      );

      yield* Deferred.await(settled).pipe(Effect.timeoutOption(SUBSCRIBE_WAIT));
      // The caller reads next: whatever woke us before that read is already in it.
      yield* Queue.clear(wakes);

      const next = (options: WakeOptions) =>
        Effect.gen(function* () {
          const live = yield* Ref.get(pushed);
          const poll = Duration.fromInputUnsafe(options.poll);
          const longest = live ? SAFETY_INTERVAL : poll;
          const wait =
            options.atMost === undefined
              ? longest
              : Duration.min(longest, Duration.fromInputUnsafe(options.atMost));
          yield* Queue.take(wakes).pipe(Effect.timeoutOption(wait));
        });

      return { next, pushed: Ref.get(pushed) } satisfies Wakeups;
    });

    return SealantEvents.of({ stream, watch });
  });

/** Events over the root's `SealantConfig` and `HttpClient`. */
export const layerNoDeps: Layer.Layer<SealantEvents, never, SseClient | SealantConfig> =
  Layer.effect(SealantEvents, make);

export const layer: Layer.Layer<SealantEvents, never, SealantConfig | HttpClient.HttpClient> =
  layerNoDeps.pipe(Layer.provide(SseClientLayer.layer));

/**
 * No push channel: `stream` is empty and every wait reads on its `poll`. For a control plane known
 * to predate `GET /v1/events`, and for tests of a wait's polling.
 */
export const layerPolling: Layer.Layer<SealantEvents> = Layer.succeed(
  SealantEvents,
  SealantEvents.of({
    stream: () => Stream.empty,
    watch: () =>
      Effect.succeed({
        next: (options) =>
          Effect.sleep(
            options.atMost === undefined
              ? options.poll
              : Duration.min(
                  Duration.fromInputUnsafe(options.poll),
                  Duration.fromInputUnsafe(options.atMost),
                ),
          ),
        pushed: Effect.succeed(false),
      }),
  }),
);
