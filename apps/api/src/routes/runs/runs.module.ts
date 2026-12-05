/**
 * Runs route handlers — the API layer of the run-detail read path.
 *
 * Run metadata (create/get/list/update) is served from {@link RunRepo}; the execution record
 * (timeline / byte-exact scrollback / loss report) is served from {@link TelemetryQuery}, which folds
 * the append-only telemetry log. uint64 sequences are emitted as decimal strings (the wire contract).
 */
import { randomUUID } from "node:crypto";

import {
  RunBadRequestError,
  RunInternalServerError,
  RunNotFoundError,
  type CreateRunRequest,
  type GetRunScrollbackQuery,
  type GetRunTimelineQuery,
  type ListRunsQuery,
  type ListRunsResponse,
  type LossSpan,
  type Run,
  type RunChangesResponse,
  type RunEvent,
  type RunLossReport,
  type RunScrollbackResponse,
  type RunStatusWire,
  type RunTimelineResponse,
  type TimelineEntry,
  type UpdateRunRequest,
} from "@sealant/api-contracts";
import { RunRepo, WorkspaceRepo } from "@sealant/db";
import { currentTraceCarrier } from "@sealant/observability";
import {
  payloadCaseValues,
  TelemetryQuery,
  TelemetryQueryInvariantError,
  type PayloadCase,
} from "@sealant/telemetry";
import { getHarnessIntegration, runExecDispatchOf } from "@sealant/workspaces";
import { Context, Effect, Stream } from "effect";

import { wakeDispatchedRun } from "../../services/control-plane-capabilities/wake.js";
import { requireActiveRunRoom, spendOwnerLaunch } from "../../services/owner-budgets.js";
import { OWNER_REQUIRED_HINT, ownerScopeOf, scopeAdmits } from "../../services/owner-scope.js";
import { CurrentPrincipal } from "../../services/service-principals.js";
import { internalErrors } from "../internal-error.js";

// StreamKind numerics from @sealant/runtime-protocol (avoid a runtime dep for constants).
const STREAM_KIND_STDOUT = 2;
const STREAM_KIND_STDERR = 3;
const STREAM_KIND_PTY_OUTPUT = 5;
// Reconstruct scrollback up to "everything" when no explicit upper bound is given (uint64 max).
const MAX_SEQUENCE = 9_223_372_036_854_775_807n;

type RunRepoService = Context.Service.Shape<typeof RunRepo>;
type RunRecord = NonNullable<Effect.Success<ReturnType<RunRepoService["getRunById"]>>>;

// A FK violation surfaces as pg code 23503 (or "foreign key" text) on the underlying SqlError, which
// the repo wraps as the tagged error's `cause` — NOT its static top-level message. Walk the chain.
const isForeignKeyViolation = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
    const record = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (record.code === "23503") {
      return true;
    }
    if (
      typeof record.message === "string" &&
      record.message.toLowerCase().includes("foreign key")
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
};

const { withInternalError: withRunInternalError, failInternal } = internalErrors(
  (message) => new RunInternalServerError({ message }),
);

/** Maps a runs-table record to the wire run resource (shared with the workspaces exec endpoint). */
export const mapRun = (run: RunRecord): Run => ({
  runId: run.id,
  workspaceId: run.workspaceId,
  ...(run.attemptId === null ? {} : { attemptId: run.attemptId }),
  ownerUserId: run.ownerUserId,
  harnessId: run.harnessId,
  mode: run.mode,
  status: run.status,
  ...(run.prompt === null ? {} : { prompt: run.prompt }),
  ...(run.command === null
    ? {}
    : {
        command: {
          executable: run.command.executable,
          args: [...run.command.args],
          ...(run.command.argCount === undefined ? {} : { argCount: run.command.argCount }),
          ...(run.command.argLengths === undefined
            ? {}
            : { argLengths: [...run.command.argLengths] }),
          ...(run.command.cwd === undefined ? {} : { cwd: run.command.cwd }),
        },
      }),
  ...(run.metadata === null ? {} : { metadata: run.metadata }),
  ...(run.processUser === null ? {} : { user: run.processUser }),
  ...(run.exitCode === null ? {} : { exitCode: run.exitCode }),
  ...(run.exitSignal === null ? {} : { exitSignal: run.exitSignal }),
  ...(run.errorMessage === null ? {} : { errorMessage: run.errorMessage }),
  ...(run.startedAt === null ? {} : { startedAt: run.startedAt.toISOString() }),
  ...(run.finishedAt === null ? {} : { finishedAt: run.finishedAt.toISOString() }),
  ...(run.recordDeletedAt === null ? {} : { recordDeletedAt: run.recordDeletedAt.toISOString() }),
  createdAt: run.createdAt.toISOString(),
  updatedAt: run.updatedAt.toISOString(),
});

const requireRun = (runId: string, ownerUserId: string | undefined) =>
  Effect.gen(function* () {
    // Before the lookup: a call that names no owner learns nothing, not even a timing difference.
    const scope = yield* ownerScopeOf(ownerUserId);
    if (scope.kind === "missing") {
      return yield* new RunNotFoundError({
        message: `Run not found: ${runId} (${OWNER_REQUIRED_HINT})`,
      });
    }
    const runs = yield* RunRepo;
    const run = yield* withRunInternalError(runs.getRunById(runId), "Failed to load run.");
    // Owner-scoped reads answer a uniform 404 — never reveal that the id exists for someone else.
    if (run === undefined || !scopeAdmits(scope, run.ownerUserId)) {
      return yield* new RunNotFoundError({ message: `Run not found: ${runId}` });
    }
    return run;
  });

const parseSequence = (raw: string | undefined, field: string) => {
  if (raw === undefined) {
    return Effect.succeed(undefined);
  }
  try {
    return Effect.succeed(BigInt(raw));
  } catch {
    return Effect.fail(new RunBadRequestError({ message: `${field} must be a decimal integer.` }));
  }
};

const isPayloadCase = (value: string): value is PayloadCase =>
  (payloadCaseValues as readonly string[]).includes(value);

const parseKinds = (raw: string | undefined) => {
  if (raw === undefined) {
    return Effect.succeed(undefined);
  }
  const values = raw
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (values.length === 0 || !values.every(isPayloadCase)) {
    return Effect.fail(
      new RunBadRequestError({
        message: `kinds must be a comma-separated list of: ${payloadCaseValues.join(", ")}.`,
      }),
    );
  }
  return Effect.succeed(values);
};

const parseLimit = (raw: string | undefined, fallback: number, max: number) => {
  if (raw === undefined) {
    return Effect.succeed(fallback);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    return Effect.fail(
      new RunBadRequestError({ message: `limit must be an integer between 1 and ${max}.` }),
    );
  }
  return Effect.succeed(value);
};

/** The SSH gateway's harness id: the only runs its secret may create or update. */
const SSH_GATEWAY_HARNESS_ID = "ssh";

const isGatewayRecordedRun = (run: {
  readonly harnessId: string;
  readonly mode: string | null | undefined;
}): boolean => run.harnessId === SSH_GATEWAY_HARNESS_ID && run.mode === "interactive";

/**
 * The run an earlier create with this key made, as this create's answer, or a refusal when that
 * run is in another workspace: a key names one create, and this request is not a retry of it. A
 * run still `queued` with a command is woken again: its dispatch committed with it, and the
 * earlier create's wake-up may not have landed (the reaper would wake it later anyway).
 */
const replayRun = (run: RunRecord, payload: CreateRunRequest, idempotencyKey: string) =>
  run.workspaceId === payload.workspaceId
    ? (run.status === "queued" && run.command !== null && run.mode !== "interactive"
        ? wakeDispatchedRun(run.id)
        : Effect.void
      ).pipe(Effect.as(mapRun(run)))
    : Effect.fail(
        new RunBadRequestError({
          message: `The idempotency key ${idempotencyKey} was used for a run in another workspace; create with a new key.`,
        }),
      );

export const createRun = Effect.fn("sealant.run.create")(function* (
  payload: CreateRunRequest,
  idempotencyKey?: string,
) {
  const runs = yield* RunRepo;

  const principal = yield* CurrentPrincipal;
  if (
    principal.kind === "gateway" &&
    !isGatewayRecordedRun({ harnessId: payload.harnessId, mode: payload.mode })
  ) {
    return yield* new RunBadRequestError({
      message: "The SSH gateway records interactive ssh runs only.",
    });
  }

  // The run executes inside the workspace, so the workspace must be the named owner's. A
  // foreign key proved only that both rows exist: any owner could start a run, server-side, in
  // another owner's workspace. Uniform 404, like every other owner mismatch.
  const workspace = yield* withRunInternalError(
    (yield* WorkspaceRepo).getWorkspaceById(payload.workspaceId),
    "Failed to load workspace.",
  );
  if (workspace === undefined || workspace.ownerUserId !== payload.ownerUserId) {
    return yield* new RunNotFoundError({
      message: `Workspace not found: ${payload.workspaceId}`,
    });
  }

  // A retry of a create whose answer was lost: answer its run, spending no budget and starting
  // nothing. Keys are the owner's, so another owner's run is never found.
  if (idempotencyKey !== undefined) {
    const earlier = yield* withRunInternalError(
      runs.getRunByIdempotencyKey({ ownerUserId: payload.ownerUserId, idempotencyKey }),
      "Failed to load the run by idempotency key.",
    );
    if (earlier !== undefined) {
      return yield* replayRun(earlier, payload, idempotencyKey);
    }
  }

  // Budgets last among the refusals (CORE-04), before the run row exists.
  yield* requireActiveRunRoom(payload.ownerUserId);
  yield* spendOwnerLaunch(payload.ownerUserId);

  // Resolve the invocation: an explicit command wins (custom harnesses); otherwise, for a
  // one-shot run with a prompt on a built-in harness, the control plane constructs it — the
  // server-side invoke knowledge that lets a re-fetched workspace handle start a harness.
  const resolvedCommand = (() => {
    if (payload.command !== undefined) {
      return {
        executable: payload.command.executable,
        args: [...payload.command.args],
        ...(payload.command.cwd === undefined ? {} : { cwd: payload.command.cwd }),
      };
    }
    if (payload.prompt === undefined || payload.mode === "interactive") {
      return undefined;
    }
    const integration = getHarnessIntegration(payload.harnessId);
    if (integration === undefined) {
      return undefined;
    }
    const built = integration.buildRunCommand(payload.prompt);
    return { executable: built.executable, args: [...built.args] };
  })();

  const runId = `run_${randomUUID()}`;
  // With a resolved command (explicit or server-constructed), the worker EXECUTES the run: its
  // dispatch commits with the run, so the run is never `queued` with nothing to execute it. Absent
  // any command, the run row is created but not executed (the legacy host-local caller-runs-it
  // path).
  const executes = resolvedCommand !== undefined && payload.mode !== "interactive";
  const input = {
    id: runId,
    workspaceId: payload.workspaceId,
    ownerUserId: payload.ownerUserId,
    harnessId: payload.harnessId,
    ...(payload.mode === undefined ? {} : { mode: payload.mode }),
    ...(payload.prompt === undefined ? {} : { prompt: payload.prompt }),
    ...(payload.attemptId === undefined ? {} : { attemptId: payload.attemptId }),
    ...(resolvedCommand === undefined ? {} : { command: resolvedCommand }),
    ...(payload.metadata === undefined ? {} : { metadata: { ...payload.metadata } }),
    ...(executes
      ? {
          dispatch: runExecDispatchOf(
            { runId, command: resolvedCommand },
            yield* currentTraceCarrier,
          ),
        }
      : {}),
  };
  // With a key, a create racing this one may have made the run first: answer that one.
  const created = yield* (
    idempotencyKey === undefined
      ? Effect.map(runs.createRun(input), (run) => ({ run, replayed: false }))
      : runs.createRunOnce({ ...input, idempotencyKey })
  ).pipe(
    Effect.catch(
      (error): Effect.Effect<never, RunBadRequestError | RunInternalServerError> =>
        isForeignKeyViolation(error)
          ? Effect.fail(
              new RunBadRequestError({
                message: `Unknown workspace or owner for run (workspace=${payload.workspaceId}).`,
              }),
            )
          : failInternal("Failed to create run.", error),
    ),
  );
  if (created.replayed && idempotencyKey !== undefined) {
    return yield* replayRun(created.run, payload, idempotencyKey);
  }
  const run = created.run;
  if (executes) yield* wakeDispatchedRun(run.id);
  return mapRun(run);
});

export const listRuns = Effect.fn("sealant.run.list")(function* (query: ListRunsQuery) {
  if ((yield* ownerScopeOf(query.ownerUserId)).kind === "missing") {
    return yield* new RunBadRequestError({ message: `${OWNER_REQUIRED_HINT}.` });
  }
  const limit = yield* parseLimit(query.limit, 50, 200);
  const runs = yield* RunRepo;
  const items = yield* withRunInternalError(
    runs.listRuns({
      ...(query.workspaceId === undefined ? {} : { workspaceId: query.workspaceId }),
      ...(query.ownerUserId === undefined ? {} : { ownerUserId: query.ownerUserId }),
      ...(query.status === undefined ? {} : { statuses: [query.status] }),
      limit,
    }),
    "Failed to list runs.",
  );
  return { items: items.map(mapRun) } satisfies ListRunsResponse;
});

// A run read Mend polls several times a second: its one query sits directly under the request,
// with no span of its own.
export const getRun = Effect.fnUntraced(function* (runId: string, ownerUserId?: string) {
  const run = yield* requireRun(runId, ownerUserId);
  return mapRun(run);
});

// One query, polled after each exec: no span of its own, as for `getRun`.
export const getRunChanges = Effect.fnUntraced(function* (runId: string, ownerUserId?: string) {
  const run = yield* requireRun(runId, ownerUserId);
  // A reading that succeeded records both, empty when nothing changed; a run that has not
  // ended, that no reading ran for (a workspace session's run, a run cancelled or failed
  // before its reading, a row from before readings were recorded), or whose reading failed
  // records neither — never reported as "no changes", and each said as what happened.
  const available = run.diff !== null || run.changedFiles !== null;
  const ended = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  return {
    files: (run.changedFiles ?? []).map((file) => ({
      path: file.path,
      change: file.change,
      ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
    })),
    diff: run.diff ?? "",
    available,
    ...(available
      ? {}
      : {
          unavailableReason:
            run.changesReadFailedAt !== null
              ? "reading the run's changes failed"
              : ended
                ? "no reading of the run's changes was recorded"
                : "the run has not ended",
        }),
  } satisfies RunChangesResponse;
});

export const updateRun = Effect.fn("sealant.run.update")(function* (input: {
  readonly runId: string;
  readonly payload: UpdateRunRequest;
}) {
  const runs = yield* RunRepo;
  const run = yield* requireRun(input.runId, input.payload.ownerUserId);
  // The SSH gateway's secret records the interactive runs of the sessions it carries, and
  // nothing else: it is a narrower authority than a service key, not a second one.
  const principal = yield* CurrentPrincipal;
  if (principal.kind === "gateway" && !isGatewayRecordedRun(run)) {
    return yield* new RunNotFoundError({ message: `Run not found: ${input.runId}` });
  }
  const status: RunStatusWire | undefined = input.payload.status;

  const capturedChanges = {
    ...(input.payload.changesReadFailed === true ? { changesReadFailed: true } : {}),
    ...(input.payload.diff === undefined ? {} : { diff: input.payload.diff }),
    ...(input.payload.changedFiles === undefined
      ? {}
      : {
          changedFiles: input.payload.changedFiles.map((file) => ({
            path: file.path,
            change: file.change,
            ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
          })),
        }),
  };
  const updated = yield* withRunInternalError(
    status === "running"
      ? runs.markRunRunning({ id: input.runId })
      : status === "completed"
        ? runs.markRunCompleted({
            id: input.runId,
            // No exit code given: nothing recorded one, and none is made up.
            ...(input.payload.exitCode === undefined
              ? { exitUnrecorded: true as const }
              : { exitCode: input.payload.exitCode }),
            ...capturedChanges,
          })
        : status === "failed"
          ? runs.markRunFailed({
              id: input.runId,
              ...(input.payload.exitCode === undefined ? {} : { exitCode: input.payload.exitCode }),
              ...(input.payload.errorMessage === undefined
                ? {}
                : { errorMessage: input.payload.errorMessage }),
              ...capturedChanges,
            })
          : Effect.succeed<RunRecord | null>(null),
    "Failed to update run.",
  );

  if (status !== "running" && status !== "completed" && status !== "failed") {
    return yield* new RunBadRequestError({
      message: "updateRun supports status transitions to running, completed, or failed.",
    });
  }

  // A run that settled already keeps its outcome: neither a failure nor a completion is written
  // over it, and the run is answered as it stands.
  const current =
    updated === null && (status === "failed" || status === "completed")
      ? yield* withRunInternalError(runs.getRunById(input.runId), "Failed to read the run.")
      : updated;
  if (current === null || current === undefined) {
    return yield* new RunNotFoundError({ message: `Run not found: ${input.runId}` });
  }

  return mapRun(current);
});

export const getRunTimeline = Effect.fn("sealant.run.get_timeline")(function* (input: {
  readonly runId: string;
  readonly query: GetRunTimelineQuery;
}) {
  yield* requireRun(input.runId, input.query.ownerUserId);
  const fromSequence = yield* parseSequence(input.query.fromSequence, "fromSequence");
  const toSequence = yield* parseSequence(input.query.toSequence, "toSequence");
  const limit = yield* parseLimit(input.query.limit, 500, 5000);
  const kinds = yield* parseKinds(input.query.kinds);

  const query = yield* TelemetryQuery;
  const chunk = yield* withRunInternalError(
    Stream.runCollect(
      query.getTimeline(input.runId, {
        ...(fromSequence === undefined ? {} : { fromSequence }),
        ...(toSequence === undefined ? {} : { toSequence }),
        ...(kinds === undefined ? {} : { cases: kinds }),
        limit,
      }),
    ),
    "Failed to read run timeline.",
  );

  const items = Array.from(chunk).map(
    (entry): TimelineEntry => ({
      eventId: entry.eventId,
      sequence: entry.sequence.toString(),
      kind: entry.kind,
      occurredAt: entry.occurredAt.toString(),
      summary: entry.summary,
      ...(entry.ref === null || entry.ref === undefined ? {} : { ref: entry.ref }),
      ...(entry.processId === null ? {} : { processId: entry.processId }),
      ...(entry.executionId === null || entry.executionId === ""
        ? {}
        : { executionId: entry.executionId }),
      captureMethod: entry.captureMethod,
      confidence: entry.confidence,
    }),
  );

  return { items } satisfies RunTimelineResponse;
});

export const getRunEvent = Effect.fn("sealant.run.get_event")(function* (input: {
  readonly runId: string;
  readonly sequence: string;
  readonly ownerUserId?: string | undefined;
}) {
  yield* requireRun(input.runId, input.ownerUserId);
  const sequence = yield* parseSequence(input.sequence, "sequence");
  if (sequence === undefined) {
    return yield* new RunBadRequestError({ message: "sequence must be a decimal integer." });
  }

  const query = yield* TelemetryQuery;
  // A missing sequence is an InvariantError from TelemetryQuery — surface it as a 404, not a 500.
  const row = yield* query.getEvent(input.runId, sequence).pipe(
    Effect.catch(
      (error): Effect.Effect<never, RunNotFoundError | RunInternalServerError> =>
        error instanceof TelemetryQueryInvariantError
          ? Effect.fail(
              new RunNotFoundError({
                message: `No event at sequence ${input.sequence} for run ${input.runId}.`,
              }),
            )
          : failInternal("Failed to read run event.", error),
    ),
  );

  return {
    eventId: row.eventId,
    runId: row.runId,
    runtimeId: row.runtimeId,
    ...(row.executionId === null ? {} : { executionId: row.executionId }),
    ...(row.sessionId === null ? {} : { sessionId: row.sessionId }),
    ...(row.processId === null ? {} : { processId: row.processId }),
    ...(row.requestId === null ? {} : { requestId: row.requestId }),
    schemaVersion: row.schemaVersion,
    sequence: row.sequence.toString(),
    observedAt: row.observedAt.toString(),
    monotonicTimestamp: row.monotonicTimestamp.toString(),
    captureMethod: row.captureMethod,
    confidence: row.confidence,
    payloadCase: row.payloadCase,
    payload: row.payload,
    ingestedAt: row.ingestedAt.toISOString(),
  } satisfies RunEvent;
});

export const getRunScrollback = Effect.fn("sealant.run.get_scrollback")(function* (input: {
  readonly runId: string;
  readonly query: GetRunScrollbackQuery;
}) {
  yield* requireRun(input.runId, input.query.ownerUserId);
  const atSequence = (yield* parseSequence(input.query.atSequence, "atSequence")) ?? MAX_SEQUENCE;
  const fromSequence = yield* parseSequence(input.query.fromSequence, "fromSequence");
  const limit = yield* parseLimit(input.query.limit, 5000, 10_000);
  const streamKind =
    input.query.stream === "stdout"
      ? STREAM_KIND_STDOUT
      : input.query.stream === "stderr"
        ? STREAM_KIND_STDERR
        : STREAM_KIND_PTY_OUTPUT;

  const query = yield* TelemetryQuery;
  // Range reads go through the sequence-ordered chunk fold (the resumable path); the legacy
  // whole-history read keeps the stream-offset reassembly order.
  const buffer = yield* fromSequence === undefined && input.query.limit === undefined
    ? withRunInternalError(
        Stream.runCollect(
          query.reconstructScrollback(input.runId, input.query.processId, streamKind, atSequence),
        ),
        "Failed to reconstruct run scrollback.",
      ).pipe(Effect.map((chunk) => Buffer.concat(Array.from(chunk))))
    : withRunInternalError(
        query.scrollbackChunks(input.runId, streamKind, {
          processId: input.query.processId,
          ...(fromSequence === undefined ? {} : { fromSequence }),
          toSequence: atSequence,
          limit,
        }),
        "Failed to reconstruct run scrollback.",
      ).pipe(Effect.map((chunks) => Buffer.concat(chunks.map((chunk) => chunk.bytes))));

  return {
    processId: input.query.processId,
    stream: input.query.stream,
    byteCount: buffer.byteLength,
    contentBase64: buffer.toString("base64"),
  } satisfies RunScrollbackResponse;
});

export const getRunLoss = Effect.fn("sealant.run.get_loss")(function* (
  runId: string,
  ownerUserId?: string,
) {
  yield* requireRun(runId, ownerUserId);
  const query = yield* TelemetryQuery;
  const report = yield* withRunInternalError(
    query.getLossReport(runId),
    "Failed to read loss report.",
  );

  return {
    runId: report.runId,
    droppedEventCount: report.droppedEventCount.toString(),
    sequenceGapCount: report.sequenceGapCount,
    watchOverflowCount: report.watchOverflowCount,
    earlyClose: report.earlyClose,
    spans: report.spans.map(
      (span): LossSpan => ({
        kind: span.kind,
        ...(span.fromSequence === null || span.fromSequence === undefined
          ? {}
          : { fromSequence: span.fromSequence.toString() }),
        ...(span.toSequence === null || span.toSequence === undefined
          ? {}
          : { toSequence: span.toSequence.toString() }),
        ...(span.droppedCount === null || span.droppedCount === undefined
          ? {}
          : { droppedCount: span.droppedCount.toString() }),
        detectedVia: span.detectedVia,
        ...(span.reason === null || span.reason === undefined ? {} : { reason: span.reason }),
      }),
    ),
  } satisfies RunLossReport;
});
