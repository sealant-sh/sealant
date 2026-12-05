import type { TimelineEntry } from "@sealant/api-contracts";
import { Duration, Effect, Layer, Option, Stream } from "effect";
import type { HttpClient } from "effect/http";

import * as SealantApiClientLayer from "../api-client/layer.js";
import { SealantApiClient } from "../api-client/service.js";
import { SealantConfig } from "../config/service.js";
import { currentOwner } from "../context.js";
import { SealantWaitTimeoutError, transported } from "../errors.js";
import * as SealantEventsLayer from "../events/layer.js";
import { SealantEvents } from "../events/service.js";
import { Runs, type StreamOptions, type TimelineOptions, type WaitOptions } from "./service.js";
import { awaitRunSettled, TERMINAL_RUN_STATUSES, untraced } from "./wait.js";

/** How often a stream reads the record while the run is going: new entries are not pushed. */
const STREAM_POLL = Duration.millis(500);

const timedOut = (operation: string, code: string, timeout: Duration.Input, message: string) =>
  new SealantWaitTimeoutError({
    operation,
    code,
    message,
    timeoutMs: Duration.toMillis(Duration.fromInputUnsafe(timeout)),
  });

export const make: Effect.Effect<
  Runs["Service"],
  never,
  SealantApiClient | SealantEvents | SealantConfig
> = Effect.gen(function* () {
  const client = yield* SealantApiClient;
  const events = yield* SealantEvents;
  const config = yield* SealantConfig;
  const owner = currentOwner.pipe(Effect.provideService(SealantConfig, config));

  const get = Effect.fnUntraced(function* (runId: string) {
    const ownerUserId = yield* owner;
    return yield* client.runs
      .getRun({ params: { runId }, query: { ownerUserId } })
      .pipe(transported("Runs.get"));
  });

  const timeline = Effect.fnUntraced(function* (runId: string, options: TimelineOptions = {}) {
    const ownerUserId = yield* owner;
    const response = yield* client.runs
      .getRunTimeline({
        params: { runId },
        query: {
          ownerUserId,
          ...(options.from === undefined ? {} : { fromSequence: options.from.toString() }),
          ...(options.kinds === undefined ? {} : { kinds: options.kinds.join(",") }),
        },
      })
      .pipe(transported("Runs.timeline"));
    return response.items;
  });

  const changes = Effect.fnUntraced(function* (runId: string) {
    const ownerUserId = yield* owner;
    return yield* client.runs
      .getRunChanges({ params: { runId }, query: { ownerUserId } })
      .pipe(transported("Runs.changes"));
  });

  const wait = Effect.fn("sealant.sdk.wait_run_settled")(function* (
    runId: string,
    options: WaitOptions = {},
  ) {
    const ownerUserId = yield* owner;
    const wakeups = yield* events.watch({ ownerUserId, runId });
    const settled = awaitRunSettled(wakeups, untraced(get(runId)));
    const { timeout } = options;
    if (timeout === undefined) return yield* settled;
    return yield* settled.pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            timedOut(
              "Runs.wait",
              "run_wait_timeout",
              timeout,
              `Run ${runId} was not terminal ${Duration.format(Duration.fromInputUnsafe(timeout))} after the wait started.`,
            ),
          ),
      }),
    );
  }, Effect.scoped);

  /** Where the stream is: the next sequence to read, and whether the run was seen terminal. */
  interface Cursor {
    readonly from: bigint | undefined;
    readonly read: "first" | "following" | "final";
  }

  const stream = (runId: string, options: StreamOptions = {}) => {
    const tail = Stream.unwrap(
      Effect.gen(function* () {
        const ownerUserId = yield* owner;
        const wakeups = yield* events.watch({ ownerUserId, runId });
        const initial: Cursor = { from: options.from, read: "first" };
        return Stream.paginate(
          initial,
          Effect.fnUntraced(function* (cursor) {
            if (cursor.read === "following") {
              yield* wakeups.next({ poll: STREAM_POLL, atMost: STREAM_POLL });
            }
            // The first read is the caller's; the ones that follow are polls.
            const read = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              cursor.read === "following" ? untraced(effect) : effect;
            const entries: ReadonlyArray<TimelineEntry> = yield* read(
              timeline(runId, { from: cursor.from }),
            );
            const last = entries.at(-1);
            const from = last === undefined ? cursor.from : BigInt(last.sequence) + 1n;
            // The reads after the run was seen terminal catch what was written as it ended, a
            // page at a time, until one comes back empty.
            if (cursor.read === "final") {
              const more =
                entries.length === 0
                  ? Option.none<Cursor>()
                  : Option.some<Cursor>({ from, read: "final" });
              return [entries, more] as const;
            }
            const run = yield* read(get(runId));
            const next: Cursor = {
              from,
              read: TERMINAL_RUN_STATUSES.has(run.status) ? "final" : "following",
            };
            return [entries, Option.some(next)] as const;
          }),
        );
      }),
    );
    const { timeout } = options;
    if (timeout === undefined) return tail;
    return tail.pipe(
      Stream.interruptWhen(
        Effect.flatMap(Effect.sleep(timeout), () =>
          Effect.fail(
            timedOut(
              "Runs.stream",
              "run_stream_timeout",
              timeout,
              `Run ${runId} was still going when its record stream's ${Duration.format(Duration.fromInputUnsafe(timeout))} timeout passed.`,
            ),
          ),
        ),
      ),
    );
  };

  return Runs.of({ get, timeline, changes, wait, stream });
});

export const layerNoDeps: Layer.Layer<
  Runs,
  never,
  SealantApiClient | SealantEvents | SealantConfig
> = Layer.effect(Runs, make);

export const layer: Layer.Layer<Runs, never, SealantConfig | HttpClient.HttpClient> =
  layerNoDeps.pipe(Layer.provide([SealantEventsLayer.layer, SealantApiClientLayer.layer]));
