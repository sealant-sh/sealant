/**
 * The session handlers against a recording daemon and in-memory rows: what the daemon was asked
 * (opens, closes, signals) and how the session and its run were settled. The API's settings name
 * one service key, given through a test `ConfigProvider` (`testApiServices`).
 */
import {
  ControlPlaneEventBusLayer,
  DatabaseTransaction,
  AccessTokenRepo,
  RunRepo,
  WorkspaceAttemptRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceSessionRepo,
  type CreateWorkspaceSessionInput,
  type RunExit,
  type RunRepoService,
  type WorkspaceRepoService,
  type WorkspaceSession,
  type WorkspaceRuntimeInstanceRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
  WorkspaceCaptureDrainRepo,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runRow, runtimeInstanceRow, sessionRow, workspaceRow } from "@sealant/db/testing/rows";
import { TelemetryQuery } from "@sealant/telemetry";
import { capabilitiesReport } from "@sealant/telemetry/testing";
import {
  DaemonConnectionsLayer,
  SealantRuntime,
  TransportError,
  type SealantError,
  type SealantOpenSessionOptions,
  type SealantSession,
  type SealantSessionOpened,
  type SealantSessionSummary,
} from "@sealant/workspaces";
import { Effect, Layer, Stream } from "effect";

import { testApiServices } from "../../config/api-env.fixture.js";
import * as ExecutorAnswersLayer from "../../services/executor-answers/layer.js";
import { ExecutorAnswers } from "../../services/executor-answers/service.js";

const sessionsModule = await import("./sessions.module.js");

export const OWNER = "usr_alice";
const HEADERS = { authorization: "Bearer svc-test" };
const workspace = workspaceRow({ id: "wks_1", ownerUserId: OWNER, latestRunId: "run_1" });

export const LEADER = { sessionId: "dsess_1", processId: "proc_1", pid: 42 };

interface Row {
  id: string;
  runId: string;
  status: WorkspaceSession["status"];
  daemonSessionId: string | null;
  daemonProcessId: string | null;
  argv: readonly string[];
}

/** What the daemon does when asked: `list` sees every open it was asked for. */
export interface Daemon {
  readonly open: (
    options: SealantOpenSessionOptions,
  ) => Effect.Effect<SealantSessionOpened, SealantError>;
  readonly list: (
    opened: readonly SealantOpenSessionOptions[],
  ) => Effect.Effect<readonly SealantSessionSummary[], SealantError>;
}

export const transportLost = () =>
  new TransportError({
    operation: "openSession",
    message: "connection closed",
    cause: new Error("connection closed"),
  });

/** The leader the daemon opened for the first open's run, as `listSessions` reports it. */
export const listedLeader = (opened: readonly SealantOpenSessionOptions[]) =>
  Effect.succeed<readonly SealantSessionSummary[]>([
    {
      ...LEADER,
      cols: 80,
      rows: 24,
      mode: "pty",
      ...(opened[0]?.executionId === undefined ? {} : { executionId: opened[0].executionId }),
    },
  ]);

/**
 * The `processExited` event's `ref` once the leader has been closed: an exit code, a signal, or
 * `undefined` for an exit that is never recorded.
 */
export type RecordedExit = { readonly exitCode: number } | { readonly signal: number } | undefined;

export const harness = (daemon: Daemon, settings: { readonly exit?: RecordedExit } = {}) => {
  const exitRef = "exit" in settings ? settings.exit : { exitCode: 0 };
  const recorded: {
    readonly opened: SealantOpenSessionOptions[];
    readonly closed: string[];
    readonly signals: Array<readonly ["session" | "process", string, number]>;
    readonly runCommands: unknown[];
    readonly stored: CreateWorkspaceSessionInput[];
    readonly settled: string[];
    readonly runExits: RunExit[];
    row: Row | undefined;
  } = {
    opened: [],
    closed: [],
    signals: [],
    runCommands: [],
    stored: [],
    settled: [],
    runExits: [],
    row: undefined,
  };
  const rowView = (row: Row) =>
    sessionRow({
      id: row.id,
      workspaceId: workspace.id,
      runId: row.runId,
      ownerUserId: OWNER,
      status: row.status,
      argv: row.argv.slice(0, 1),
      argCount: row.argv.length - 1,
      argLengths: row.argv.slice(1).map((word) => Buffer.byteLength(word)),
      cwd: "/workspace/repo",
      cols: 80,
      rows: 24,
      mode: "pty",
      daemonSessionId: row.daemonSessionId,
      daemonProcessId: row.daemonProcessId,
      exitCode: null,
      exitSignal: null,
      errorMessage: null,
      metadata: null,
      createdAt: new Date(0),
      endedAt: null,
    });
  const live = fakeService<SealantSession>({
    // The pool drains every connection's events; this daemon sends none.
    events: Stream.never,
    closed: Effect.never,
    capabilities: Effect.succeed(capabilitiesReport([])),
    openSession: (options: SealantOpenSessionOptions) =>
      Effect.suspend(() => {
        recorded.opened.push(options);
        return daemon.open(options);
      }),
    listSessions: Effect.suspend(() => daemon.list(recorded.opened)),
    closeSession: (daemonSessionId: string) =>
      Effect.sync(() => {
        recorded.closed.push(daemonSessionId);
      }),
    signalSession: (sessionId, signal) =>
      Effect.sync(() => {
        recorded.signals.push(["session", sessionId, signal]);
      }),
    signalProcess: (processId, signal) =>
      Effect.sync(() => {
        recorded.signals.push(["process", processId, signal]);
      }),
  });
  const layer = Layer.mergeAll(
    Layer.succeed(WorkspaceCaptureDrainRepo, fakeService({})),
    Layer.succeed(
      WorkspaceRepo,
      fakeService<WorkspaceRepoService>({
        getWorkspaceById: () => Effect.succeed(workspace),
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
          getRuntimeInstanceByRunId: () =>
            Effect.succeed(
              runtimeInstanceRow({
                runId: "run_1",
                status: "ready",
                adapter: "docker",
                resourceId: "container-1",
                reference: "container-1",
                endpoint: null,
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
    Layer.succeed(
      WorkspaceAttemptRepo,
      fakeService({
        getAttemptSnapshotByRunId: () => Effect.succeed(undefined),
      }),
    ),
    Layer.succeed(
      RunRepo,
      fakeService<RunRepoService>({
        createRun: (input) =>
          Effect.sync(() => {
            recorded.runCommands.push(input.command);
            return runRow();
          }),
        markRunRunning: () => Effect.succeed(runRow()),
        markRunFailed: (input) =>
          Effect.sync(() => {
            recorded.settled.push(`run failed: ${input.errorMessage}`);
            return null;
          }),
        markRunCompleted: (input) =>
          Effect.sync(() => {
            recorded.settled.push("run completed");
            recorded.runExits.push(
              input.exitCode !== undefined
                ? { exitCode: input.exitCode }
                : input.exitSignal !== undefined
                  ? { exitSignal: input.exitSignal }
                  : { exitUnrecorded: true },
            );
            return null;
          }),
      }),
    ),
    Layer.succeed(
      WorkspaceSessionRepo,
      fakeService({
        createSession: (input: CreateWorkspaceSessionInput) =>
          Effect.sync(() => {
            recorded.stored.push(input);
            recorded.row = {
              id: input.id,
              runId: input.runId,
              status: "starting",
              daemonSessionId: null,
              daemonProcessId: null,
              argv: input.argv,
            };
            return rowView(recorded.row);
          }),
        getSessionById: () =>
          Effect.sync(() => (recorded.row === undefined ? undefined : rowView(recorded.row))),
        markSessionRunning: (input) =>
          Effect.sync(() => {
            if (recorded.row === undefined) return null;
            recorded.row.status = "running";
            recorded.row.daemonSessionId = input.daemonSessionId;
            recorded.row.daemonProcessId = input.daemonProcessId;
            return rowView(recorded.row);
          }),
        markSessionEnded: (input) =>
          Effect.sync(() => {
            recorded.settled.push(`session ${input.status}`);
            if (recorded.row === undefined) return null;
            recorded.row.status = input.status;
            return rowView(recorded.row);
          }),
      }),
    ),
    Layer.succeed(
      TelemetryQuery,
      fakeService({
        hasEpoch: () => Effect.succeed(true),
        maxSequence: () => Effect.succeed(0n),
        // A closed leader's exit, once it has been closed.
        getTimeline: () =>
          Stream.fromIterable(
            recorded.closed.length === 0 || exitRef === undefined
              ? []
              : [
                  {
                    eventId: "evt_exit",
                    sequence: 1n,
                    kind: "processExited",
                    occurredAt: 1n,
                    summary: "",
                    ref: exitRef,
                    processId: LEADER.processId,
                    executionId: null,
                    captureMethod: 1,
                    confidence: 1,
                  },
                ],
          ),
      }),
    ),
    DaemonConnectionsLayer.layer.pipe(
      Layer.provideMerge(
        Layer.succeed(SealantRuntime, fakeService({ connect: () => Effect.succeed(live) })),
      ),
    ),
    Layer.succeed(AccessTokenRepo, fakeService({})),
    ControlPlaneEventBusLayer.layerMemory,
    Layer.succeed(DatabaseTransaction, { run: (effect) => effect }),
    Layer.succeed(ExecutorAnswers, Effect.runSync(ExecutorAnswersLayer.make)),
    testApiServices({ SEALANT_SERVICE_KEYS: "svc-test" }),
  );
  return { layer, recorded };
};

export type Harness = ReturnType<typeof harness>;

export const create = (argv: readonly string[], { layer }: Harness) =>
  Effect.runPromiseExit(
    sessionsModule
      .createSession({
        headers: HEADERS,
        payload: { workspaceId: workspace.id, ownerUserId: OWNER, argv },
      })
      .pipe(Effect.provide(layer)),
  );

/** Close the session, as an effect the caller runs. */
export const closing = (sessionId: string, { layer }: Harness) =>
  sessionsModule
    .closeSession({ sessionId, headers: HEADERS, payload: { ownerUserId: OWNER } })
    .pipe(Effect.provide(layer));

export const close = (sessionId: string, h: Harness) =>
  Effect.runPromiseExit(closing(sessionId, h));

/** Send a signal to the session over HTTP, by its POSIX number. */
export const signal = (sessionId: string, posix: number, { layer }: Harness) =>
  Effect.runPromiseExit(
    sessionsModule
      .signalSession({
        sessionId,
        headers: HEADERS,
        payload: { ownerUserId: OWNER, signal: posix },
      })
      .pipe(Effect.provide(layer)),
  );
