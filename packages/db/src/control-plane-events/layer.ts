import * as PgClient from "@effect/sql-pg/PgClient";
import { Cause, Effect, Exit, Layer, Option, Schedule, Schema, type Scope, Stream } from "effect";
import type { SqlError } from "effect/sql/SqlError";

import { makeHub } from "./hub.js";
import {
  CONTROL_PLANE_EVENTS_CHANNEL,
  ControlPlaneEventBus,
  controlPlaneBusEventSchema,
} from "./service.js";

/**
 * Between failed LISTENs: half a second, doubling to at most 30 seconds, jittered so the processes
 * of a fleet do not reconnect in step. It starts again from half a second after every LISTEN that
 * was confirmed.
 */
const reconnect = Schedule.min([
  Schedule.exponential("500 millis"),
  Schedule.spaced("30 seconds"),
]).pipe(Schedule.jittered);

/** After a confirmed LISTEN is lost, the wait before the next, so one that drops at once can't spin. */
const RELISTEN_AFTER = "1 second";

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(controlPlaneBusEventSchema));

/**
 * The bus over `open`, which LISTENs, succeeding once the LISTEN is confirmed with the payloads
 * from then on, and whose stream ends or fails when the connection is lost. One fiber in the
 * layer's scope holds it open. Whatever is notified while it is not listening is gone, so
 * subscribers hear `listen-lost` when a confirmed LISTEN is lost and `listen-resumed` each time
 * one is confirmed; a database that stays down sends nothing more. A listen that ends interrupted
 * (its connection closed as the pool shuts down) ends the bus's listening quietly. A payload that is not an event
 * this version knows (one a newer migration sends) is dropped.
 */
export const makeWith = <E>(
  open: Effect.Effect<Stream.Stream<string, E>, E, Scope.Scope>,
): Effect.Effect<ControlPlaneEventBus["Service"], never, Scope.Scope> =>
  Effect.gen(function* () {
    const hub = yield* makeHub;

    const publishPayload = (payload: string) =>
      Option.match(decodeEvent(payload), {
        onNone: () => Effect.logDebug("dropped a control-plane event this version does not know"),
        onSome: hub.publish,
      });

    // Fails only when the LISTEN is not confirmed; once it is, answers how the listening ended.
    const listenOnce = Effect.scoped(
      Effect.gen(function* () {
        const payloads = yield* open;
        yield* hub.publish({ type: "resync", reason: "listen-resumed" });
        return yield* Effect.exit(Stream.runForEach(payloads, publishPayload));
      }),
    );

    // A LISTEN the database refused is tried again; a defect is a bug, not a refusal, and stops
    // the listening with an error logged (below) rather than being retried.
    const listen = listenOnce.pipe(
      Effect.tapError((error) =>
        Effect.logWarning("could not listen for control-plane events; retrying", error),
      ),
      Effect.retry(reconnect),
      Effect.flatMap((ended) =>
        // The pool closes a listen's connection only as it shuts down, and the listen then ends
        // interrupted: the process is stopping, so nothing was lost and there is nothing to retry.
        Exit.isFailure(ended) && Cause.hasInterruptsOnly(ended.cause)
          ? Effect.interrupt
          : Effect.logWarning(
              "lost the control-plane events listen; reconnecting",
              Exit.isFailure(ended) ? Cause.pretty(ended.cause) : "the listen ended",
            ).pipe(
              Effect.andThen(hub.publish({ type: "resync", reason: "listen-lost" })),
              Effect.andThen(Effect.sleep(RELISTEN_AFTER)),
            ),
      ),
      Effect.forever,
      Effect.annotateLogs({ channel: CONTROL_PLANE_EVENTS_CHANNEL }),
    );
    yield* listen.pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logError("stopped listening for control-plane events", cause),
      ),
      Effect.forkScoped,
    );

    return ControlPlaneEventBus.of({ subscribe: hub.subscribe });
  });

/** LISTEN on the channel, holding one connection of the pool for as long as the scope lives. */
const openListen = (
  sql: PgClient.PgClient,
): Effect.Effect<Stream.Stream<string, SqlError>, SqlError, Scope.Scope> =>
  Effect.map(sql.listen(CONTROL_PLANE_EVENTS_CHANNEL), (notifications) =>
    Stream.map(Stream.fromQueue(notifications), (notification) => notification.payload),
  );

export const make: Effect.Effect<
  ControlPlaneEventBus["Service"],
  never,
  PgClient.PgClient | Scope.Scope
> = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient;
  return yield* makeWith(openListen(sql));
});

/** One LISTEN per process: provide it once at the composition root, never per request. */
export const layer: Layer.Layer<ControlPlaneEventBus, never, PgClient.PgClient> = Layer.effect(
  ControlPlaneEventBus,
  make,
);

export { layerMemory } from "./memory.js";
