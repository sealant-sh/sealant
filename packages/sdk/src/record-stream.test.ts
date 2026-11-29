/**
 * `run.record.stream()` follows a run until it is terminal, however long that takes; it stops early
 * only when its caller aborts, or throws `SealantTimeoutError` when its caller set a timeout. It
 * never ends quietly while the run is still going. Driven against a stub contract client.
 */
import type { Run as WireRun, TimelineEntry as WireTimelineEntry } from "@sealant/api-contracts";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type ControlPlaneClient, SealantApiClient } from "./effect/api-client.js";
import type { SdkRuntime, SdkServices } from "./effect/runtime.js";
import type { SdkContext } from "./facade/context.js";
import { makeRunRecord } from "./facade/record.js";
import { SealantTimeoutError } from "./index.js";
import { resolveInternalConfig } from "./internal/config.js";

const wireRun = (status: WireRun["status"]): WireRun => ({
  runId: "run_1",
  workspaceId: "ws_1",
  ownerUserId: "usr_local",
  harnessId: "opencode",
  mode: "one-shot",
  status,
  createdAt: "2026-07-06T00:00:00.000Z",
  updatedAt: "2026-07-06T00:00:00.000Z",
});

const wireEntry = (sequence: number): WireTimelineEntry => ({
  eventId: `e${sequence}`,
  sequence: String(sequence),
  kind: "ioChunk",
  occurredAt: String(sequence),
  summary: "ioChunk",
  ref: { stream: 2, byteCount: "1" },
  captureMethod: 2,
  confidence: 1,
});

const HOUR_MS = 60 * 60 * 1_000;

/**
 * A run that writes one entry per status check and turns `completed` after `polls` checks. Each
 * check also moves the SDK's clock on by `clockStepMs`, so a long run passes in milliseconds.
 */
const makeRun = (options: { readonly polls: number; readonly clockStepMs: number }) => {
  let offset = 0;
  const realNow = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => realNow() + offset);
  let checks = 0;
  const written: WireTimelineEntry[] = [];
  const runs = {
    getRunTimeline: ({ query }: { query: { fromSequence?: string } }) =>
      Effect.sync(() => ({
        items: written.filter((entry) => BigInt(entry.sequence) >= BigInt(query.fromSequence ?? 0)),
      })),
    getRun: () =>
      Effect.sync(() => {
        checks += 1;
        offset += options.clockStepMs;
        written.push(wireEntry(checks));
        return wireRun(checks >= options.polls ? "completed" : "running");
      }),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stubs only the run reads the stream calls; the derived client is far wider.
  const client = { runs } as unknown as ControlPlaneClient;
  const runtime: SdkRuntime = {
    run: <A, E>(effect: Effect.Effect<A, E, SdkServices>): Promise<A> =>
      Effect.runPromise(Effect.provideService(effect, SealantApiClient, client)),
    dispose: () => Promise.resolve(),
  };
  const ctx: SdkContext = {
    runtime,
    config: resolveInternalConfig({ baseUrl: "http://stub.invalid" }),
  };
  return { record: makeRunRecord(ctx, "run_1"), checks: () => checks };
};

const sequencesOf = async (entries: AsyncIterable<{ readonly sequence: bigint }>) => {
  const seen: bigint[] = [];
  for await (const entry of entries) seen.push(entry.sequence);
  return seen;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("run.record.stream()", () => {
  it("keeps following a run that goes on for hours, and ends with its last entry", async () => {
    const { record } = makeRun({ polls: 3, clockStepMs: HOUR_MS });

    expect(await sequencesOf(record.stream())).toEqual([1n, 2n, 3n]);
  });

  it("throws a typed timeout once the caller's timeout passes with the run still going", async () => {
    const { record, checks } = makeRun({ polls: 100, clockStepMs: 61_000 });

    const seen: bigint[] = [];
    const failure = await (async () => {
      for await (const entry of record.stream({ timeoutMs: 60_000 })) seen.push(entry.sequence);
    })().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SealantTimeoutError);
    expect(failure).toMatchObject({ code: "run_stream_timeout", timeoutMs: 60_000 });
    expect(seen).toEqual([]);
    expect(checks()).toBe(1);
  });

  it("stops quietly when the caller aborts, without reading on", async () => {
    const { record, checks } = makeRun({ polls: 100, clockStepMs: 0 });
    const abort = new AbortController();

    const seen: bigint[] = [];
    for await (const entry of record.stream({ signal: abort.signal })) {
      seen.push(entry.sequence);
      abort.abort();
    }

    expect(seen).toEqual([1n]);
    expect(checks()).toBe(2);
  });
});
