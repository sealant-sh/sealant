/**
 * TelemetryIngester — one `Effect.gen` Stream program per run. It owns a DEDICATED second
 * `SealantRuntime.connect` (never sharing execInWorkspace's single-consumer iterator) and drains the
 * WHOLE runtime telemetry stream (heartbeats, drops, all processes) for the connection's lifetime —
 * no `takeUntil(processExited)`.
 *
 * Pipeline: events -> per-runtime gap detection + loss-span persist (tap) -> bound the unbounded
 * SDK queue (groupedWithin) -> normalize + attribute (an event whose execution id names a sibling
 * run is stored under THAT run; a file change no execution claims under none) + idempotent
 * appendBatch (mapEffect, retried) -> runDrain.
 * A finalizer closes the epoch and records `early_close` unless a clean terminal STOPPED was observed
 * (stream-end is SUSPICIOUS, never a clean EOF).
 *
 * Beside it, the events sealantd spooled while no recorder was connected are asked for on the same
 * connection, so they arrive through the same pipeline. A daemon that names `events.spool-ack.v1`
 * keeps them until this connection acknowledges them, which it does only once every event it had
 * sent by then is stored; an older one that names `events.spool-replay.v1` counts them delivered
 * once sent. A live event can arrive before the spooled ones it follows (sealantd sends this
 * connection live events from the moment it connects), so until the replay is stored the
 * connection holds back gap detection, not the events, then checks what it held in sequence order:
 * a spooled event that arrives behind a later live one is never recorded as lost.
 *
 * A daemon that also names `events.live-ack.v1` is asked to keep the live events too: after each
 * batch is committed the connection acknowledges the highest sequence of this runtime it has
 * stored, so a batch the database could not take, or a connection lost before its batch was
 * committed, leaves those events with sealantd for the next recorder. Where events were lost on
 * the connection the ack says so, and sealantd keeps every event since the last ack. An older
 * daemon counts live events delivered once sent, as before.
 */
import { RuntimeState } from "@sealant/runtime-client";
import type { EventEnvelope } from "@sealant/runtime-protocol";
import {
  LIVE_ACK_CAPABILITY,
  SealantRuntime,
  type SealantRuntimeService,
  type SealantSession,
  type SealantTarget,
  SPOOL_ACK_CAPABILITY,
  SPOOL_REPLAY_CAPABILITY,
} from "@sealant/workspaces";
import {
  Cause,
  Config,
  Context,
  Deferred,
  Effect,
  Layer,
  Ref,
  Schedule,
  Stream,
  SubscriptionRef,
} from "effect";
import type * as Scope from "effect/Scope";

import {
  attributeBatch,
  collectExecutionIds,
  ExecutionRunResolver,
  type ExecutionRunResolverService,
} from "./attribution.js";
import {
  TelemetrySinkConflictError,
  type TelemetryIngesterError,
  withTelemetryIngesterError,
} from "./errors.js";
import { advanceSequence, markerLossSpan, normalizeEnvelope } from "./normalize.js";
import { applyOutputBudget, makeOutputBudgetState } from "./output-budget.js";
import { TelemetrySink, type TelemetrySinkService } from "./sink.js";
import type { GapDetectionState, LossSpanInput } from "./types.js";

const BATCH_SIZE = 256;
const BATCH_WINDOW = "250 millis";

const NO_CAPABILITIES: ReadonlyArray<string> = [];

/**
 * The most events whose gap check waits for the spooled replay. Past it they are checked as they
 * stand: a replay that large would be recorded with a gap, as before, rather than held in memory.
 */
const MAX_HELD_FOR_REPLAY = 65_536;

/** How a write to the database is tried again before the ingest gives it up. */
const DATABASE_RETRY = Schedule.max([Schedule.exponential("100 millis"), Schedule.recurs(5)]);

/**
 * Asks sealantd for the events it spooled while no recorder was connected, and once it has sent
 * them, waits until `stored` reaches every event the connection had yielded by then, then settles
 * `replayed` and, on a daemon that keeps them until told, acknowledges them. `stored` counts the
 * events of `session.events` handled in order, stored or deliberately left out. `replayed` is
 * settled however this ends: nothing waits on it for longer than the replay takes.
 */
const takeSpooledEvents = (
  session: SealantSession,
  stored: SubscriptionRef.SubscriptionRef<bigint>,
  supports: ReadonlyArray<string>,
  liveAck: boolean,
  replayed: Deferred.Deferred<void>,
) =>
  Effect.gen(function* () {
    const acks = supports.includes(SPOOL_ACK_CAPABILITY);
    if (!acks && !supports.includes(SPOOL_REPLAY_CAPABILITY)) return;
    // With `liveAck` the claim also makes this connection the one live events wait for: it is
    // asked for even when nothing is spooled.
    const sent = acks
      ? yield* session.claimSpooledEvents(liveAck ? { liveAck: true } : undefined)
      : yield* session.replaySpooledEvents;
    if (sent === 0) return;
    const sentThrough = yield* session.eventsReadThrough;
    yield* SubscriptionRef.changes(stored).pipe(
      Stream.filter((count) => count >= sentThrough),
      Stream.runHead,
    );
    yield* Deferred.succeed(replayed, undefined);
    if (acks) yield* session.ackSpooledEvents;
  }).pipe(
    Effect.ensuring(Deferred.succeed(replayed, undefined)),
    // The events stay spooled for the next recorder; the live stream is not held up for them.
    Effect.catch((error) =>
      Effect.logWarning("telemetry: could not take the daemon's spooled events").pipe(
        Effect.annotateLogs({ error: error.message }),
      ),
    ),
    // Forked beside the live stream and never joined: a defect is said here or nowhere.
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logError("telemetry: taking the daemon's spooled events failed", cause),
    ),
  );

/** What reaches the ingest's first stage: an event, or word that the spooled replay is stored. */
type Arrival =
  | { readonly kind: "event"; readonly env: EventEnvelope }
  | { readonly kind: "replayed" };

/** An event whose gap check waits for the replay: all the check needs of it. */
interface HeldSequence {
  readonly runtimeId: string;
  readonly sequence: bigint;
  readonly marker: boolean;
}

export interface TelemetryIngesterService {
  /** Ingest the full telemetry stream for `runId` from `target` until the connection ends. */
  readonly run: (
    runId: string,
    target: SealantTarget,
  ) => Effect.Effect<void, TelemetryIngesterError, Scope.Scope>;
}

export class TelemetryIngester extends Context.Service<
  TelemetryIngester,
  TelemetryIngesterService
>()("@sealant/telemetry/TelemetryIngester") {}

/** One GiB of stored output per run connection unless the operator says otherwise. */
export const DEFAULT_RUN_OUTPUT_BUDGET_BYTES = 1024 * 1024 * 1024;

export const makeTelemetryIngester = (
  runtime: SealantRuntimeService,
  sink: TelemetrySinkService,
  resolver: ExecutionRunResolverService,
  /** `SEALANT_BUDGET_RUN_OUTPUT_BYTES`; 0 stores every byte. */
  runOutputBudgetBytes: number = DEFAULT_RUN_OUTPUT_BUDGET_BYTES,
): TelemetryIngesterService => ({
  run: (runId, target) =>
    withTelemetryIngesterError(
      "run",
      Effect.gen(function* () {
        const session = yield* runtime.connect(target);
        const health = yield* session.health;
        const runtimeId = health.runtimeId;
        // Read once: what the connection's daemon keeps until this connection says it is stored.
        // Unread, nothing is claimed or acknowledged and the live stream is recorded as before.
        const supports = yield* session.capabilities.pipe(
          Effect.map((capabilities): ReadonlyArray<string> => capabilities.supports),
          Effect.catch((error) =>
            Effect.logWarning("telemetry: could not read the daemon's capabilities").pipe(
              Effect.annotateLogs({ error: error.message }),
              Effect.as(NO_CAPABILITIES),
            ),
          ),
        );
        const liveAck =
          supports.includes(SPOOL_ACK_CAPABILITY) && supports.includes(LIVE_ACK_CAPABILITY);

        yield* sink.openEpoch({ runId, runtimeId, schemaVersion: 0 });
        const resume = yield* sink.getMaxSequence(runtimeId);
        const sawTerminalStop = yield* Ref.make(false);

        // Per-connection attribution cache: execution id -> attributed run id (or null = known
        // non-run). Safe to cache both ways for the connection's lifetime — clients create the run
        // row BEFORE threading its id as an execution id, so an id's resolution never changes. A
        // lookup that failed answered nothing and is not cached: this batch's events fall back to
        // the default run, and the next batch asks again.
        const attributionCache = new Map<string, string | null>();
        const resolveAttributions = (
          executionIds: ReadonlySet<string>,
        ): Effect.Effect<ReadonlyMap<string, string>> =>
          Effect.gen(function* () {
            const unknown = new Set([...executionIds].filter((id) => !attributionCache.has(id)));
            if (unknown.size > 0) {
              yield* resolver.resolve({ defaultRunId: runId, executionIds: unknown }).pipe(
                Effect.retry(DATABASE_RETRY),
                Effect.map((answer) => {
                  for (const id of unknown) attributionCache.set(id, answer.get(id) ?? null);
                }),
                Effect.catch((error) =>
                  Effect.logWarning(
                    "telemetry: execution-run attribution lookup failed; this batch falls back",
                  ).pipe(Effect.annotateLogs({ error: error.message })),
                ),
              );
            }
            const resolutions = new Map<string, string>();
            for (const id of executionIds) {
              const attributed = attributionCache.get(id);
              if (attributed !== null && attributed !== undefined) {
                resolutions.set(id, attributed);
              }
            }
            return resolutions;
          });

        // Per-runtime gap-detection state. Mutated in-order by the single-fiber stream tap.
        // Seeding 0 when nothing is stored keeps the record HONEST about late attachment: the
        // daemon numbers events from 0, so a first-seen sequence > 1 on a fresh runtime means the
        // head of the stream predates this connection (live-tail protocol, no replay yet) and is
        // recorded as a sequence-gap loss span instead of silently starting mid-stream.
        const outputBudget = makeOutputBudgetState();
        // How many of the connection's events the pipeline has handled, in order.
        const stored = yield* SubscriptionRef.make(0n);
        const gapState: GapDetectionState = {
          lastSequenceByRuntime: new Map([[runtimeId, resume ?? 0n]]),
        };
        // The highest live sequence sealantd has been told is stored; below its first, 0, at first.
        let ackedThrough = -1n;

        /**
         * After a batch is committed: every live event of this runtime up to the batch's highest
         * sequence is stored, since batches are committed in the order they were read. An ack that
         * fails is said and left: the next one covers it, and until then sealantd keeps the events.
         */
        const ackLive = (batch: ReadonlyArray<EventEnvelope>) =>
          Effect.gen(function* () {
            let through = ackedThrough;
            for (const env of batch) {
              if (env.runtimeId === runtimeId && env.sequence > through) through = env.sequence;
            }
            if (through === ackedThrough) return;
            yield* session.ackLiveEvents(through).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  ackedThrough = through;
                }),
              ),
              Effect.catch((error) =>
                Effect.logWarning("telemetry: could not acknowledge stored live events").pipe(
                  Effect.annotateLogs({ error: error.message, throughSequence: String(through) }),
                ),
              ),
            );
          });

        // Gap checks wait while the spooled replay may still bring events from before the live
        // ones already here; `held` is undefined once they no longer wait.
        const replayed = yield* Deferred.make<void>();
        let held: HeldSequence[] | undefined =
          supports.includes(SPOOL_ACK_CAPABILITY) || supports.includes(SPOOL_REPLAY_CAPABILITY)
            ? []
            : undefined;
        const recordLoss = (span: LossSpanInput | undefined) =>
          span === undefined ? Effect.void : sink.insertLossSpan({ runId, runtimeId, span });
        /** Checks what was held in sequence order, and every event after it as it comes. */
        const releaseHeld = Effect.suspend(() => {
          const waiting = held ?? [];
          held = undefined;
          return Effect.forEach(
            waiting.toSorted((a, b) =>
              a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0,
            ),
            (event) =>
              recordLoss(advanceSequence(gapState, event.runtimeId, event.sequence, event.marker)),
            { discard: true },
          );
        });
        const checkForLoss = (env: EventEnvelope) =>
          Effect.gen(function* () {
            const marker = markerLossSpan(env);
            // A marker's span is its own, whatever arrived before it.
            yield* recordLoss(marker);
            if (held === undefined) {
              yield* recordLoss(
                advanceSequence(gapState, env.runtimeId, env.sequence, marker !== undefined),
              );
              return;
            }
            held.push({
              runtimeId: env.runtimeId,
              sequence: env.sequence,
              marker: marker !== undefined,
            });
            if (held.length >= MAX_HELD_FOR_REPLAY) yield* releaseHeld;
          });

        const arrivals = Stream.merge(
          session.events.pipe(Stream.map((env): Arrival => ({ kind: "event", env }))),
          Stream.fromEffect(Deferred.await(replayed)).pipe(
            Stream.map((): Arrival => ({ kind: "replayed" })),
          ),
          // The connection's events decide when the ingest ends, never the replay's word.
          { haltStrategy: "left" },
        );

        const drain = arrivals.pipe(
          Stream.tap((arrival) =>
            Effect.gen(function* () {
              if (arrival.kind === "replayed") return yield* releaseHeld;
              const { env } = arrival;
              // Only this run of sealantd stopping ends the recording cleanly: a replayed STOPPED is
              // an earlier run's, spooled before this one started.
              if (
                env.runtimeId === runtimeId &&
                env.payload.case === "runtimeStateChanged" &&
                env.payload.value.state === RuntimeState.STOPPED
              ) {
                yield* Ref.set(sawTerminalStop, true);
              }
              yield* checkForLoss(env);
            }),
          ),
          Stream.filter((arrival) => arrival.kind === "event"),
          Stream.map((arrival) => arrival.env),
          Stream.groupedWithin(BATCH_SIZE, BATCH_WINDOW),
          Stream.mapEffect((batch) =>
            Effect.gen(function* () {
              const budgeted = applyOutputBudget(
                outputBudget,
                [...batch].map(normalizeEnvelope),
                runOutputBudgetBytes,
              );
              if (budgeted.lossSpan !== undefined) {
                yield* sink.insertLossSpan({ runId, runtimeId, span: budgeted.lossSpan });
              }
              const normalized = budgeted.batch;
              const resolutions = yield* resolveAttributions(collectExecutionIds(normalized));
              const { attributed } = attributeBatch(normalized, resolutions);
              // A conflict is the log's answer, not a fault to retry: the sink has stored the rest
              // of the batch and logged it, and one event must not end the runtime's recording.
              yield* sink.appendBatch({ runId, runtimeId, batch: attributed }).pipe(
                Effect.retry({
                  schedule: DATABASE_RETRY,
                  while: (error) => !(error instanceof TelemetrySinkConflictError),
                }),
                Effect.catchTag("TelemetrySinkConflictError", () => Effect.void),
              );
              yield* SubscriptionRef.update(stored, (count) => count + BigInt(batch.length));
              if (liveAck) yield* ackLive([...batch]);
            }),
          ),
          Stream.runDrain,
        );

        yield* Effect.forkScoped(takeSpooledEvents(session, stored, supports, liveAck, replayed));
        yield* drain.pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              const stopped = yield* Ref.get(sawTerminalStop);
              yield* sink
                .closeEpoch({
                  runId,
                  runtimeId,
                  closeReason: stopped ? "shutdown" : "stream-end",
                  suspicious: !stopped,
                })
                .pipe(Effect.ignore);
            }),
          ),
        );
      }),
    ),
});

export const TelemetryIngesterLive: Layer.Layer<
  TelemetryIngester,
  Config.ConfigError,
  SealantRuntime | TelemetrySink | ExecutionRunResolver
> = Layer.effect(
  TelemetryIngester,
  Effect.gen(function* () {
    const runtime = yield* SealantRuntime;
    const sink = yield* TelemetrySink;
    const resolver = yield* ExecutionRunResolver;
    const runOutputBudgetBytes = yield* Config.Int("SEALANT_BUDGET_RUN_OUTPUT_BYTES").pipe(
      Config.withDefault(DEFAULT_RUN_OUTPUT_BUDGET_BYTES),
    );
    return makeTelemetryIngester(runtime, sink, resolver, runOutputBudgetBytes);
  }),
);
