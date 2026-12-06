/**
 * A run's record read whole, as Effects over `SealantApiClient`: the terminal commands folded from
 * its timeline, their transcript, and what of the record was lost. Each call acts for
 * `ActingOwner` (else the configured owner) and keeps the caller's `RequestPriority`, so one layer
 * serves every user. They answer what the Promise facade's `run.record.commands()`,
 * `.transcript()` and `.loss()` answer.
 */
import type { TimelineEntry as WireTimelineEntry } from "@sealant/api-contracts";
import { Effect } from "effect";

import {
  reconstructCommands,
  renderTranscript,
  TIMELINE_PAGE_SIZE,
  toLossReport,
} from "../internal/record.js";
import type { LossReport, RunCommand } from "../types.js";
import type { SealantApiClient } from "./api-client/service.js";
import type { SealantConfig } from "./config/service.js";
import { currentOwner } from "./context.js";
import type { EndpointError } from "./endpoint.js";
import { transported } from "./errors.js";
import { getRunLossOp, getRunTimelineOp } from "./operations.js";

type RecordReadError = EndpointError<"runs", "getRunTimeline">;

/** The run's whole timeline, a page at a time until one comes back short. */
const readTimeline = (
  runId: string,
): Effect.Effect<
  ReadonlyArray<WireTimelineEntry>,
  RecordReadError,
  SealantApiClient | SealantConfig
> =>
  Effect.gen(function* () {
    const ownerUserId = yield* currentOwner;
    const entries: WireTimelineEntry[] = [];
    let from: bigint | undefined;
    for (;;) {
      const page = yield* getRunTimelineOp(runId, {
        ownerUserId,
        limit: String(TIMELINE_PAGE_SIZE),
        ...(from === undefined ? {} : { fromSequence: from.toString() }),
      }).pipe(transported("Runs.record"));
      entries.push(...page);
      const last = page.at(-1);
      if (page.length < TIMELINE_PAGE_SIZE || last === undefined) return entries;
      from = BigInt(last.sequence) + 1n;
    }
  });

/** The terminal commands the run started, in order, each with its exit and how much it printed. */
export const runRecordCommands: (
  runId: string,
) => Effect.Effect<readonly RunCommand[], RecordReadError, SealantApiClient | SealantConfig> =
  Effect.fn("sealant.sdk.run_record_commands")(function* (runId: string) {
    return reconstructCommands(yield* readTimeline(runId));
  });

/** {@link runRecordCommands} as the text a person reads: one block per command. */
export const runRecordTranscript: (
  runId: string,
) => Effect.Effect<string, RecordReadError, SealantApiClient | SealantConfig> = Effect.fn(
  "sealant.sdk.run_record_transcript",
)(function* (runId: string) {
  return renderTranscript(reconstructCommands(yield* readTimeline(runId)));
});

/** Whether the run's record is complete, and the spans of it that were lost when it is not. */
export const runRecordLoss: (
  runId: string,
) => Effect.Effect<
  LossReport,
  EndpointError<"runs", "getRunLoss">,
  SealantApiClient | SealantConfig
> = Effect.fn("sealant.sdk.run_record_loss")(function* (runId: string) {
  const ownerUserId = yield* currentOwner;
  return toLossReport(yield* getRunLossOp(runId, ownerUserId).pipe(transported("Runs.loss")));
});
