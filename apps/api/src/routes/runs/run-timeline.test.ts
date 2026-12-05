/**
 * `GET /v1/runs/:id/timeline` asks the telemetry query for at most `limit` entries, so a page of a
 * long run reads that page and no more. The query answers as Postgres does under `LIMIT`; the bound
 * itself is proven against Postgres in `@sealant/telemetry`'s `telemetry.db.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest";
import { RunRepo, type RunRepoService } from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runRow } from "@sealant/db/testing/rows";
import { TelemetryQuery, type TelemetryQueryService } from "@sealant/telemetry";
import { Effect, Layer, Stream } from "effect";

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

const readTimeline = (query: { readonly limit?: string; readonly fromSequence?: string }) =>
  Effect.gen(function* () {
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
    const response = yield* getRunTimeline({
      runId: run.id,
      query: { ownerUserId: "usr_a", ...query },
    }).pipe(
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
    );
    return { asked, sequences: response.items.map((item) => item.sequence) };
  });

describe("GET /v1/runs/:id/timeline", () => {
  it.effect("asks the query for the page's limit, not the whole run", () =>
    Effect.gen(function* () {
      const page = yield* readTimeline({ limit: "2" });
      expect(page.asked).toEqual([{ limit: 2 }]);
      expect(page.sequences).toEqual(["1", "2"]);
    }),
  );

  it.effect("reads the next page from its cursor with the same bound", () =>
    Effect.gen(function* () {
      const page = yield* readTimeline({ fromSequence: "3", limit: "2" });
      expect(page.asked).toEqual([{ fromSequence: 3n, limit: 2 }]);
      expect(page.sequences).toEqual(["3", "4"]);
    }),
  );

  it.effect("bounds a request that names no limit at the default of 500", () =>
    Effect.gen(function* () {
      const page = yield* readTimeline({});
      expect(page.asked).toEqual([{ limit: 500 }]);
      expect(page.sequences).toEqual(["1", "2", "3", "4", "5"]);
    }),
  );
});
