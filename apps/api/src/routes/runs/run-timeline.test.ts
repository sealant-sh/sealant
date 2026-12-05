/**
 * `GET /v1/runs/:id/timeline` asks the telemetry query for at most `limit` entries, so a page of a
 * long run reads that page and no more. The query answers as Postgres does under `LIMIT`; the bound
 * itself is proven against Postgres in `@sealant/telemetry`'s `telemetry.db.test.ts`.
 */
import { RunRepo, type RunRepoService } from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runRow } from "@sealant/db/testing/rows";
import { TelemetryQuery, type TelemetryQueryService } from "@sealant/telemetry";
import { Effect, Layer, Stream } from "effect";
import { describe, expect, it } from "vitest";

import { testApiEnv } from "../../config/api-env.fixture.js";
import { CurrentPrincipal } from "../../services/service-principals.js";
import { getRunTimeline } from "./runs.module.js";

type TimelineOptions = Parameters<TelemetryQueryService["getTimeline"]>[1];

const run = runRow({ ownerUserId: "usr_a" });

const entry = (sequence: bigint) => ({
  eventId: `evt_${sequence}`,
  sequence,
  kind: "processStarted",
  occurredAt: sequence * 1000n,
  summary: `event ${sequence}`,
  ref: null,
  processId: null,
  executionId: null,
  captureMethod: 1,
  confidence: 1,
});

const timeline = [1n, 2n, 3n, 4n, 5n].map(entry);

const readTimeline = async (query: { readonly limit?: string; readonly fromSequence?: string }) => {
  const asked: TimelineOptions[] = [];
  const telemetry = fakeService<TelemetryQueryService>({
    getTimeline: (_runId, options) => {
      asked.push(options);
      const from = options?.fromSequence ?? 0n;
      const matching = timeline.filter((row) => row.sequence >= from);
      return Stream.fromIterable(
        options?.limit === undefined ? matching : matching.slice(0, options.limit),
      );
    },
  });
  const response = await Effect.runPromise(
    getRunTimeline({ runId: run.id, query: { ownerUserId: "usr_a", ...query } }).pipe(
      Effect.provide(
        Layer.mergeAll(
          testApiEnv(),
          Layer.succeed(
            RunRepo,
            fakeService<RunRepoService>({ getRunById: () => Effect.succeed(run) }),
          ),
          Layer.succeed(TelemetryQuery, telemetry),
        ),
      ),
      Effect.provideService(CurrentPrincipal, { kind: "service" }),
    ),
  );
  return { asked, sequences: response.items.map((item) => item.sequence) };
};

describe("GET /v1/runs/:id/timeline", () => {
  it("asks the query for the page's limit, not the whole run", async () => {
    const page = await readTimeline({ limit: "2" });
    expect(page.asked).toEqual([{ limit: 2 }]);
    expect(page.sequences).toEqual(["1", "2"]);
  });

  it("reads the next page from its cursor with the same bound", async () => {
    const page = await readTimeline({ fromSequence: "3", limit: "2" });
    expect(page.asked).toEqual([{ fromSequence: 3n, limit: 2 }]);
    expect(page.sequences).toEqual(["3", "4"]);
  });

  it("bounds a request that names no limit at the default of 500", async () => {
    const page = await readTimeline({});
    expect(page.asked).toEqual([{ limit: 500 }]);
    expect(page.sequences).toEqual(["1", "2", "3", "4", "5"]);
  });
});
