/**
 * The stranded-run reaper's wake-ups, over a stand-in for the dispatch repository: an unclaimed
 * dispatch is woken again, a wake-up that is not sent is tried again at the next pass (never
 * recorded as sent), and a lapsed claim or an expired dispatch is settled with the words its run
 * then says. Their SQL is proved against Postgres in @sealant/db.
 */
import { describe, expect, it } from "@effect/vitest";
import { RunExecDispatchRepo, type RunExecDispatchRepoService } from "@sealant/db";
import { runRow } from "@sealant/db/testing/rows";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";

import {
  NEVER_CLAIMED_MESSAGE,
  reapStrandedRunsEffect,
  WORKER_LOST_MESSAGE,
} from "./reap-stranded-runs.js";

const world = () => {
  const calls: string[] = [];
  const repo: RunExecDispatchRepoService = {
    claim: () => Effect.die("not under test"),
    renewLease: () => Effect.die("not under test"),
    finish: () => Effect.die("not under test"),
    listUnclaimed: (input) =>
      Effect.sync(() => {
        calls.push(`listUnclaimed<=${input.wokenBefore.toISOString()}`);
        return [{ runId: "run_unclaimed", trace: null }];
      }),
    markWoken: (input) =>
      Effect.sync(() => {
        calls.push(`markWoken ${input.runId}`);
      }),
    listExpiredUnclaimed: (input) =>
      Effect.sync(() => {
        calls.push(`listExpiredUnclaimed<=${input.createdBefore.toISOString()}`);
        return [{ runId: "run_expired", trace: null }];
      }),
    expireUnclaimed: (input) =>
      Effect.sync(() => {
        calls.push(`expireUnclaimed ${input.runId}: ${input.errorMessage}`);
        return { outcome: "settled", run: runRow({ id: input.runId, status: "failed" }) } as const;
      }),
    listLapsed: (input) =>
      Effect.sync(() => {
        calls.push(`listLapsed<=${input.now.toISOString()}`);
        return [
          {
            runId: "run_lost",
            claimedBy: "worker-a:1",
            claimedAt: new Date(0),
            leaseExpiresAt: new Date(0),
          },
        ];
      }),
    settleLapsed: (input) =>
      Effect.sync(() => {
        calls.push(`settleLapsed ${input.runId} ${input.claimedBy}: ${input.errorMessage}`);
        return { outcome: "settled", run: runRow({ id: input.runId, status: "failed" }) } as const;
      }),
  };
  return { calls, layer: Layer.succeed(RunExecDispatchRepo, repo) };
};

describe("reapStrandedRunsEffect", () => {
  it.effect(
    "settles what no worker holds, and wakes an unclaimed dispatch until a wake-up is sent",
    () =>
      Effect.gen(function* () {
        const { calls, layer } = world();
        const now = Date.parse("2026-11-30T12:00:00.000Z");
        yield* TestClock.setTime(now);
        let wakeFails = true;
        const woken: string[] = [];
        const wake = (runId: string) =>
          Effect.suspend(() => {
            if (wakeFails) return Effect.fail(new Error("queue down"));
            woken.push(runId);
            return Effect.void;
          });

        const first = yield* reapStrandedRunsEffect({ wake }).pipe(Effect.provide(layer));
        expect(first).toEqual({ workerLost: 1, woken: 0, neverClaimed: 1 });
        expect(calls).toEqual([
          `listLapsed<=${new Date(now).toISOString()}`,
          `settleLapsed run_lost worker-a:1: ${WORKER_LOST_MESSAGE}`,
          `listExpiredUnclaimed<=${new Date(now - 24 * 60 * 60_000).toISOString()}`,
          `expireUnclaimed run_expired: ${NEVER_CLAIMED_MESSAGE}`,
          `listUnclaimed<=${new Date(now - 60_000).toISOString()}`,
        ]);

        // The queue is back: the next pass sends it, and records it as sent.
        calls.length = 0;
        wakeFails = false;
        const second = yield* reapStrandedRunsEffect({ wake }).pipe(Effect.provide(layer));
        expect(second.woken).toBe(1);
        expect(woken).toEqual(["run_unclaimed"]);
        expect(calls).toContain("markWoken run_unclaimed");
      }),
  );
});
