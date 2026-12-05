/**
 * The background settlement of interactive runs: a session whose exit is recorded settles exited
 * with its run completed; one whose workspace stopped settles failed; a live session on a ready
 * runtime is left alone; a run whose sessions all ended settles as its last one did; and a run with
 * no session settles only once its workspace has no ready runtime.
 *
 * The repositories are in-memory rows with the database's guards: an ended session or a settled
 * run is never written again.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  DatabaseTransaction,
  type Run,
  RunRepo,
  type WorkspaceSession,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceSessionRepo,
  type WorkspaceRuntimeInstanceRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runRow, runtimeInstanceRow, sessionRow, workspaceRow } from "@sealant/db/testing/rows";
import { TelemetryQuery, type TimelineEntry } from "@sealant/telemetry";
import { Effect, Layer, Stream } from "effect";

import { settleInteractiveRunsEffect } from "./settle-interactive-runs.js";

interface World {
  runs: Run[];
  sessions: WorkspaceSession[];
  /** Workspaces whose latest runtime is ready. */
  readonly ready: ReadonlySet<string>;
  /** The recorded `processExited` refs, by run. */
  readonly exits: ReadonlyMap<string, TimelineEntry["ref"]>;
}

const LEADER = "proc_leader";

const unsettled = (status: string) => status === "queued" || status === "running";

const layerFor = (world: World) => {
  const setRun = (id: string, change: Partial<Run>) =>
    Effect.sync(() => {
      const run = world.runs.find((row) => row.id === id);
      if (run === undefined || !unsettled(run.status)) return null;
      const next = { ...run, ...change };
      world.runs = world.runs.map((row) => (row.id === id ? next : row));
      return next;
    });
  return Layer.mergeAll(
    Layer.succeed(
      RunRepo,
      fakeService<RunRepo["Service"]>({
        listRunningInteractiveRuns: () =>
          Effect.sync(() =>
            world.runs
              .filter((run) => run.status === "running" && run.mode === "interactive")
              .map((run) => ({ id: run.id, workspaceId: run.workspaceId })),
          ),
        markRunCompleted: (input) =>
          setRun(input.id, {
            status: "completed",
            exitCode: input.exitCode ?? null,
            exitSignal: input.exitSignal ?? null,
          }),
        markRunFailed: (input) =>
          setRun(input.id, { status: "failed", errorMessage: input.errorMessage ?? null }),
      }),
    ),
    Layer.succeed(
      WorkspaceSessionRepo,
      fakeService<WorkspaceSessionRepo["Service"]>({
        listSessions: (input) =>
          Effect.sync(() =>
            world.sessions
              .filter((session) => input?.runId === undefined || session.runId === input.runId)
              .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
          ),
        getSessionById: (id) =>
          Effect.sync(() => world.sessions.find((session) => session.id === id)),
        markSessionEnded: (input) =>
          Effect.sync(() => {
            const session = world.sessions.find((row) => row.id === input.id);
            if (session === undefined || !["starting", "running"].includes(session.status)) {
              return null;
            }
            const next = {
              ...session,
              status: input.status,
              exitCode: input.exitCode ?? null,
              exitSignal: input.exitSignal ?? null,
              errorMessage: input.errorMessage ?? null,
            };
            world.sessions = world.sessions.map((row) => (row.id === input.id ? next : row));
            return next;
          }),
      }),
    ),
    Layer.succeed(
      WorkspaceRepo,
      fakeService<WorkspaceRepo["Service"]>({
        getWorkspaceById: (id) => Effect.succeed(workspaceRow({ id, latestRunId: `att_${id}` })),
      }),
    ),
    Layer.mergeAll(
      Layer.succeed(
        WorkspaceRuntimeInstanceRepo,
        fakeService<
          WorkspaceRuntimeInstanceRepoService &
            WorkspaceRuntimeLaunchRepoService &
            WorkspaceRuntimeRemainsRepoService
        >({
          getRuntimeInstanceByRunId: (attemptId) =>
            Effect.succeed(
              runtimeInstanceRow({
                runId: attemptId,
                status: world.ready.has(attemptId.replace(/^att_/, "")) ? "ready" : "stopped",
              }),
            ),
        }),
      ),
      Layer.succeed(WorkspaceRuntimeLaunchRepo, fakeService<WorkspaceRuntimeLaunchRepoService>({})),
      Layer.succeed(
        WorkspaceRuntimeRemainsRepo,
        fakeService<WorkspaceRuntimeRemainsRepoService>({}),
      ),
    ),
    Layer.succeed(DatabaseTransaction, { run: (effect) => effect }),
    Layer.succeed(
      TelemetryQuery,
      fakeService<TelemetryQuery["Service"]>({
        getTimeline: (runId) => {
          const ref = world.exits.get(runId);
          return Stream.fromIterable(
            ref === undefined
              ? []
              : [
                  {
                    eventId: `evt_${runId}`,
                    sequence: 9n,
                    kind: "processExited",
                    occurredAt: 9n,
                    summary: "",
                    ref,
                    processId: LEADER,
                    executionId: null,
                    captureMethod: 1,
                    confidence: 1,
                  },
                ],
          );
        },
      }),
    ),
  );
};

const interactive = (id: string, workspaceId: string) =>
  runRow({ id, workspaceId, mode: "interactive", status: "running" });

const liveSession = (runId: string, workspaceId: string) =>
  sessionRow({
    id: `ses_${runId}`,
    runId,
    workspaceId,
    status: "running",
    daemonSessionId: "dsess",
    daemonProcessId: LEADER,
  });

describe("settling interactive runs in the background", () => {
  it.effect("settles what ended and leaves what is live", () => {
    const world: World = {
      runs: [
        interactive("run_exited", "ws_up"),
        interactive("run_stopped", "ws_down"),
        interactive("run_live", "ws_up"),
        interactive("run_stranded", "ws_up"),
        interactive("run_gateway_up", "ws_up"),
        interactive("run_gateway_down", "ws_down"),
      ],
      sessions: [
        liveSession("run_exited", "ws_up"),
        liveSession("run_stopped", "ws_down"),
        liveSession("run_live", "ws_up"),
        // A session that ended while its run's settle did not land.
        sessionRow({
          id: "ses_stranded",
          runId: "run_stranded",
          workspaceId: "ws_up",
          status: "exited",
          exitSignal: 9,
        }),
      ],
      ready: new Set(["ws_up"]),
      exits: new Map([["run_exited", { exitCode: 3 }]]),
    };

    return Effect.gen(function* () {
      const report = yield* settleInteractiveRunsEffect;
      const run = (id: string) => world.runs.find((row) => row.id === id);
      const session = (runId: string) => world.sessions.find((row) => row.runId === runId);

      expect(report).toEqual({ settled: 4, failed: 0 });
      expect(session("run_exited")).toMatchObject({ status: "exited", exitCode: 3 });
      expect(run("run_exited")).toMatchObject({
        status: "completed",
        exitCode: 3,
        exitSignal: null,
      });
      expect(session("run_stopped")).toMatchObject({ status: "failed" });
      expect(run("run_stopped")).toMatchObject({ status: "failed" });
      expect(session("run_live")).toMatchObject({ status: "running" });
      expect(run("run_live")).toMatchObject({ status: "running" });
      expect(run("run_stranded")).toMatchObject({
        status: "completed",
        exitCode: null,
        exitSignal: 9,
      });
      expect(run("run_gateway_up")).toMatchObject({ status: "running" });
      expect(run("run_gateway_down")).toMatchObject({ status: "failed" });

      // A second pass finds nothing more to settle.
      expect(yield* settleInteractiveRunsEffect).toEqual({ settled: 0, failed: 0 });
    }).pipe(Effect.provide(layerFor(world)));
  });
});
