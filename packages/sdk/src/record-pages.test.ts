/**
 * A run's record is read whole however long it is: the server answers the timeline a page at a
 * time (500 entries unless asked for more, never more than 5000), and `replay`, `commands`,
 * `transcript`, `timeline` and `stream`'s final read follow the pages to the end. Driven against a
 * stub contract client that pages as the server does.
 */
import type { Run as WireRun, TimelineEntry as WireTimelineEntry } from "@sealant/api-contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import type { ControlPlaneClient } from "./effect/api-client/service.js";
import type { SdkContext } from "./facade/context.js";
import { makeRunRecord } from "./facade/record.js";
import { resolveInternalConfig } from "./internal/config.js";
import { stubRuntime } from "./stub-runtime.fixture.js";

const wireRun: WireRun = {
  runId: "run_1",
  workspaceId: "ws_1",
  ownerUserId: "usr_local",
  harnessId: "custom",
  mode: "one-shot",
  status: "completed",
  createdAt: "2026-07-06T00:00:00.000Z",
  updatedAt: "2026-07-06T00:00:00.000Z",
};

/** One command per three entries: started, one output chunk, exited. */
const COMMANDS = 4001;
const ENTRIES = COMMANDS * 3;

const entryAt = (sequence: number): WireTimelineEntry => {
  const step = (sequence - 1) % 3;
  const base = {
    eventId: `e${sequence}`,
    sequence: String(sequence),
    occurredAt: String(sequence),
    captureMethod: 2,
    confidence: 1,
  };
  return step === 0
    ? { ...base, kind: "processStarted", summary: "", ref: { executable: "true", argCount: 0 } }
    : step === 1
      ? { ...base, kind: "ioChunk", summary: "", ref: { stream: 2, byteCount: "1" } }
      : { ...base, kind: "processExited", summary: "", ref: { exitCode: 0 } };
};
const RECORD = Array.from({ length: ENTRIES }, (_, index) => entryAt(index + 1));

/** The server's paging: 500 entries unless the read asks for more, and never more than 5000. */
const page = (query: { readonly fromSequence?: string; readonly limit?: string }) => {
  const limit = Math.min(query.limit === undefined ? 500 : Number(query.limit), 5000);
  const from = BigInt(query.fromSequence ?? "0");
  return RECORD.filter((entry) => BigInt(entry.sequence) >= from).slice(0, limit);
};

const record = () => {
  const runs = {
    getRunTimeline: ({ query }: { query: { fromSequence?: string; limit?: string } }) =>
      Effect.sync(() => ({ items: page(query) })),
    getRun: () => Effect.succeed(wireRun),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stubs only the run reads the record calls; the derived client is far wider.
  const client = { runs } as unknown as ControlPlaneClient;
  const ctx: SdkContext = {
    runtime: stubRuntime(client),
    config: resolveInternalConfig({ baseUrl: "http://stub.invalid" }),
  };
  return makeRunRecord(ctx, "run_1");
};

const collect = async <A>(entries: AsyncIterable<A>) => {
  const seen: A[] = [];
  for await (const entry of entries) seen.push(entry);
  return seen;
};

describe("a record longer than one page", () => {
  it("replays every entry, in order", async () => {
    const replay = await record().replay();

    expect(replay.entries).toHaveLength(ENTRIES);
    expect(replay.entries.at(-1)?.sequence).toBe(BigInt(ENTRIES));
    expect(new Set(replay.entries.map((entry) => entry.sequence)).size).toBe(ENTRIES);
  });

  it("reconstructs every command and its transcript", async () => {
    const run = record();

    expect(await run.commands()).toHaveLength(COMMANDS);
    expect((await run.transcript()).match(/\$ true/g)).toHaveLength(COMMANDS);
  });

  it("iterates the whole timeline, and a finished run's stream ends with its last entry", async () => {
    const run = record();

    expect(await collect(run.timeline())).toHaveLength(ENTRIES);
    const streamed = await collect(run.stream());
    expect(streamed).toHaveLength(ENTRIES);
    expect(streamed.at(-1)?.sequence).toBe(BigInt(ENTRIES));
  });
});
