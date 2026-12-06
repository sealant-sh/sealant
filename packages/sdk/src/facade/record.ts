/**
 * The `RunRecord` facade — the execution record as the SDK exposes it. Backed by the run/record
 * contract endpoints (`client.runs.*`), it maps the wire shapes to the public types: decimal-string
 * sequences become `bigint`, base64 scrollback becomes `Uint8Array`. `replay()`/`timeline()`/
 * `scrollback()`/`loss()`/`summary()`/`stream()` are live; the time-travel folds are typed but
 * reject until their read models land (Phase 1).
 */
import {
  decodeRecordEventPayload,
  type Run as WireRun,
  type TimelineEntry as WireTimelineEntry,
} from "@sealant/api-contracts";

import {
  getRunLossOp,
  getRunOp,
  getRunScrollbackOp,
  getRunTimelineOp,
} from "../effect/operations.js";
import { SealantNotImplementedError, SealantTimeoutError } from "../errors.js";
import { elapsed } from "../internal/clock.js";
import { pause } from "../internal/pause.js";
import {
  reconstructCommands,
  renderTranscript,
  TIMELINE_PAGE_SIZE,
  toLossReport,
} from "../internal/record.js";
import type { IoStream, RunRecord, RunReplay, RunSummary, TimelineEntry } from "../types.js";
import { bindPolling, type Polling, type SdkContext } from "./context.js";

// Re-exported for the facade's own tests and callers.
export { reconstructCommands, renderTranscript, TIMELINE_PAGE_SIZE };

// Live `stream()` is poll-backed for now: it tails the timeline endpoint until the run is terminal.
// The transport swaps to SSE over Postgres LISTEN/NOTIFY in Stage 5 behind this same signature.
const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled"]);
const STREAM_POLL_INTERVAL_MS = 500;

/**
 * Maps a wire entry to the public DISCRIMINATED entry: the contract's payload schemas fold
 * `(kind, ref)` into typed `data`, degrading to the `unknown` case (raw kind + payload preserved)
 * for kinds newer than this SDK or payloads that fail their schema. Exported for tests.
 */
export const toTimelineEntry = (wire: WireTimelineEntry): TimelineEntry => ({
  sequence: BigInt(wire.sequence),
  occurredAt: wire.occurredAt,
  summary: wire.summary,
  ...(wire.processId === undefined ? {} : { processId: wire.processId }),
  ...decodeRecordEventPayload(wire.kind, wire.ref),
});

export const makeRunRecord = (ctx: SdkContext, runId: string): RunRecord => {
  const timelinePage = (from: bigint | undefined) =>
    getRunTimelineOp(runId, {
      ownerUserId: ctx.config.hostLocal.ownerUserId,
      limit: String(TIMELINE_PAGE_SIZE),
      ...(from === undefined ? {} : { fromSequence: from.toString() }),
    });

  /**
   * Every entry from `from` on, page by page, through `call`: each page's entries are yielded
   * before the next page is asked for.
   */
  async function* timelinePages(
    call: Polling["run"],
    from: bigint | undefined,
  ): AsyncGenerator<WireTimelineEntry> {
    let next = from;
    for (;;) {
      const page = await call(timelinePage(next));
      yield* page;
      const last = page.at(-1);
      if (page.length < TIMELINE_PAGE_SIZE || last === undefined) return;
      next = BigInt(last.sequence) + 1n;
    }
  }

  const inCallerTrace: Polling["run"] = (effect) => ctx.runtime.run(effect);

  const fetchTimeline = async (from?: bigint): Promise<readonly WireTimelineEntry[]> => {
    const entries: WireTimelineEntry[] = [];
    for await (const entry of timelinePages(inCallerTrace, from)) entries.push(entry);
    return entries;
  };

  return {
    runId,

    replay: async (options) => {
      const wire = await fetchTimeline();
      const entries = wire.map(toTimelineEntry);
      if (options?.onEntry !== undefined) {
        for (const entry of entries) {
          options.onEntry(entry);
        }
      }
      const replay: RunReplay = {
        entries,
        at: (sequence) => {
          let found: TimelineEntry | undefined;
          for (const entry of entries) {
            if (entry.sequence <= sequence) {
              found = entry;
            } else {
              break;
            }
          }
          return found;
        },
      };
      return replay;
    },

    commands: async () => reconstructCommands(await fetchTimeline()),

    transcript: async () => renderTranscript(reconstructCommands(await fetchTimeline())),

    stream: (options) => {
      // Captured when stream() is called: the generator's body first runs on the first next().
      // The first read and the final drain join the caller's trace; the polls between are their own.
      const polling = bindPolling(ctx);
      const signal = options?.signal;
      const timeoutMs = options?.timeoutMs;
      async function* iterate(): AsyncGenerator<TimelineEntry> {
        let from = options?.from;
        // No deadline unless the caller set one: the stream follows the run for as long as it
        // lives, and ends only at its terminal status or when `signal` aborts.
        const startedAt = elapsed();
        let call = polling.run;
        for (;;) {
          if (signal?.aborted === true) return;
          for await (const entry of timelinePages(call, from)) {
            const mapped = toTimelineEntry(entry);
            yield mapped;
            from = mapped.sequence + 1n;
          }
          // Stop once the run is terminal — with one final drain to catch entries written between the
          // last timeline fetch and the status check.
          const run = await call(getRunOp(runId, ctx.config.hostLocal.ownerUserId));
          call = polling.poll;
          if (TERMINAL_RUN_STATUSES.has(run.status)) {
            for await (const entry of timelinePages(polling.run, from)) {
              yield toTimelineEntry(entry);
            }
            return;
          }
          if (timeoutMs !== undefined && elapsed() - startedAt > timeoutMs) {
            throw new SealantTimeoutError(
              `Run ${runId} was still ${run.status} when its record stream's ${timeoutMs} ms timeout passed.`,
              { code: "run_stream_timeout", timeoutMs },
            );
          }
          await pause(STREAM_POLL_INTERVAL_MS, signal);
        }
      }
      return iterate();
    },

    timeline: (options) => {
      async function* iterate(): AsyncGenerator<TimelineEntry> {
        for await (const entry of timelinePages(inCallerTrace, options?.from)) {
          yield toTimelineEntry(entry);
        }
      }
      return iterate();
    },

    scrollback: (processId, stream: IoStream) => {
      const run = ctx.runtime;
      async function* iterate(): AsyncGenerator<Uint8Array> {
        const response = await run.run(
          getRunScrollbackOp(runId, {
            ownerUserId: ctx.config.hostLocal.ownerUserId,
            processId,
            stream,
          }),
        );
        const bytes = Buffer.from(response.contentBase64, "base64");
        if (bytes.byteLength > 0) {
          yield new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        }
      }
      return iterate();
    },

    loss: async () =>
      toLossReport(await ctx.runtime.run(getRunLossOp(runId, ctx.config.hostLocal.ownerUserId))),

    summary: async (): Promise<RunSummary> => {
      const run: WireRun = await ctx.runtime.run(getRunOp(runId, ctx.config.hostLocal.ownerUserId));
      const timeline = await fetchTimeline();
      const durationMs =
        run.startedAt !== undefined && run.finishedAt !== undefined
          ? new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()
          : undefined;
      return {
        runId,
        outcome: run.status === "completed" ? "completed" : "failed",
        entries: timeline.length,
        ...(durationMs === undefined ? {} : { durationMs }),
      };
    },

    fileTreeAt: () =>
      Promise.reject(
        new SealantNotImplementedError("record.fileTreeAt (file-tree fold arrives in Phase 1)"),
      ),

    processTreeAt: () =>
      Promise.reject(
        new SealantNotImplementedError(
          "record.processTreeAt (process-tree fold arrives in Phase 1)",
        ),
      ),
  };
};
