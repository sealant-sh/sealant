/**
 * `POST /v1/runs` for a run the worker executes: the run and its dispatch are one write, so an
 * answer of `201 queued` always has its execution waiting behind it. The audit's probe: a create
 * whose queue publish fails, retried with the same idempotency key, once answered `201 queued`
 * with nothing to execute it, and kept the owner's active-run budget spent forever. Served through
 * the real `ControlPlaneAPI` over a store that keeps runs and dispatches as Postgres does (one
 * write, both or neither); their SQL is proved in @sealant/db.
 */
import {
  RunRepo,
  RunRepoUnexpectedError,
  WorkspaceRepo,
  type CreatedRun,
  type CreateRunInput,
  type CreateRunOnceInput,
  type Run,
  type RunExecDispatchInput,
  type RunRepoService,
  type WorkspaceRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runRow, workspaceRow } from "@sealant/db/testing/rows";
import { JobQueuePublishError } from "@sealant/jobs";
import { TelemetryQuery } from "@sealant/telemetry";
import { parseRunExecDispatchPayload } from "@sealant/workspaces";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { RunExecPublisherService } from "../../services/control-plane-capabilities/service.js";
import { serveControlPlane } from "../control-plane.fixture.js";
import { RunsHandlers } from "./runs.http-api.js";

const SECRET_ARG = "--token=ghp_never_kept";

const world = () => {
  const stored = new Map<string, Run>();
  const dispatches = new Map<string, RunExecDispatchInput>();
  const wakes: string[] = [];
  let wakeFailures = 0;
  let writeFailures = 0;

  /** The run and its dispatch, written together or not at all. */
  const write = (input: CreateRunInput & { readonly idempotencyKey?: string }) =>
    Effect.suspend(() => {
      if (writeFailures > 0) {
        writeFailures -= 1;
        return Effect.fail(
          new RunRepoUnexpectedError({
            operation: "createRunOnce",
            message: "the transaction did not commit",
            cause: new Error("connection reset"),
          }),
        );
      }
      const run = runRow({
        id: input.id,
        workspaceId: input.workspaceId,
        ownerUserId: input.ownerUserId,
        harnessId: input.harnessId,
        status: "queued",
        command:
          input.command === undefined
            ? null
            : {
                executable: input.command.executable,
                args: [],
                argCount: input.command.args.length,
              },
        idempotencyKey: input.idempotencyKey ?? null,
      });
      stored.set(run.id, run);
      if (input.dispatch !== undefined) dispatches.set(run.id, input.dispatch);
      return Effect.succeed(run);
    });
  const byKey = (ownerUserId: string, idempotencyKey: string) =>
    [...stored.values()].find(
      (run) => run.ownerUserId === ownerUserId && run.idempotencyKey === idempotencyKey,
    );

  const runs = fakeService<RunRepoService>({
    getRunByIdempotencyKey: (input: { ownerUserId: string; idempotencyKey: string }) =>
      Effect.sync(() => byKey(input.ownerUserId, input.idempotencyKey)),
    listRuns: (input?: { ownerUserId?: string; statuses?: readonly string[] }) =>
      Effect.sync(() =>
        [...stored.values()].filter(
          (run) =>
            run.ownerUserId === input?.ownerUserId &&
            (input.statuses === undefined || input.statuses.includes(run.status)),
        ),
      ),
    createRun: (input: CreateRunInput) => write(input),
    createRunOnce: (input: CreateRunOnceInput) =>
      Effect.suspend((): Effect.Effect<CreatedRun, RunRepoUnexpectedError> => {
        const earlier = byKey(input.ownerUserId, input.idempotencyKey);
        return earlier === undefined
          ? Effect.map(write(input), (run) => ({ run, replayed: false }))
          : Effect.succeed({ run: earlier, replayed: true });
      }),
  });
  const workspaces = fakeService<WorkspaceRepoService>({
    getWorkspaceById: (id: string) =>
      Effect.succeed(id === "ws_a" ? workspaceRow({ id, ownerUserId: "usr_a" }) : undefined),
  });
  const { handler, dispose } = serveControlPlane({
    groups: ["runs"],
    handlers: RunsHandlers,
    provides: Layer.mergeAll(
      Layer.succeed(RunRepo, runs),
      Layer.succeed(WorkspaceRepo, workspaces),
      Layer.succeed(TelemetryQuery, fakeService({})),
      Layer.succeed(RunExecPublisherService, {
        wake: ({ runId }) => {
          if (wakeFailures > 0) {
            wakeFailures -= 1;
            return Effect.fail(
              new JobQueuePublishError({
                queue: "test",
                message: "queue down",
                cause: new Error("queue down"),
              }),
            );
          }
          wakes.push(runId);
          return Effect.void;
        },
      }),
    ),
  });
  disposers.push(dispose);

  const create = async (key?: string) => {
    const response = await handler(
      new Request("http://localhost/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(key === undefined ? {} : { "idempotency-key": key }),
        },
        body: JSON.stringify({
          workspaceId: "ws_a",
          ownerUserId: "usr_a",
          harnessId: "custom",
          mode: "one-shot",
          command: { executable: "agent", args: [SECRET_ARG] },
        }),
      }),
    );
    const json: unknown = await response.json();
    return { status: response.status, json };
  };

  /** Every `queued` run the store holds has its execution waiting: the audit's invariant. */
  const strandedRuns = () =>
    [...stored.values()].filter((run) => run.status === "queued" && !dispatches.has(run.id));

  return {
    create,
    stored,
    dispatches,
    wakes,
    strandedRuns,
    failNextWakes: (count: number) => {
      wakeFailures = count;
    },
    failNextWrites: (count: number) => {
      writeFailures = count;
    },
  };
};

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

const runIdOf = (json: unknown): string =>
  typeof json === "object" && json !== null && "runId" in json && typeof json.runId === "string"
    ? json.runId
    : "";

describe("POST /v1/runs when the queue does not take the wake-up", () => {
  it("answers 201 queued with its dispatch committed, and the retry with the key wakes it again", async () => {
    const w = world();
    w.failNextWakes(1);

    const first = await w.create("key_probe");
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ status: "queued" });
    const runId = runIdOf(first.json);
    // The command waits in the run's dispatch, though no wake-up was sent.
    expect(w.wakes).toEqual([]);
    const dispatch = w.dispatches.get(runId);
    expect(dispatch).toBeDefined();
    expect(parseRunExecDispatchPayload(dispatch?.kind ?? "", dispatch?.payload).command).toEqual({
      executable: "agent",
      args: [SECRET_ARG],
    });
    // The run record keeps no argument.
    expect(JSON.stringify(first.json)).not.toContain(SECRET_ARG);
    expect(w.strandedRuns()).toEqual([]);

    // The retry answers the same run, and wakes its dispatch again; no second run or dispatch.
    const retry = await w.create("key_probe");
    expect(retry.status).toBe(201);
    expect(runIdOf(retry.json)).toBe(runId);
    expect(w.wakes).toEqual([runId]);
    expect(w.stored.size).toBe(1);
    expect(w.dispatches.size).toBe(1);
    expect(w.strandedRuns()).toEqual([]);
  });

  it("answers 500 and leaves nothing when the run and its dispatch do not commit; the retry creates it", async () => {
    const w = world();
    w.failNextWrites(1);

    const failed = await w.create("key_probe");
    expect(failed.status).toBe(500);
    expect(w.stored.size).toBe(0);
    expect(w.dispatches.size).toBe(0);

    const retry = await w.create("key_probe");
    expect(retry.status).toBe(201);
    expect(retry.json).toMatchObject({ status: "queued" });
    expect(w.dispatches.has(runIdOf(retry.json))).toBe(true);
    expect(w.wakes).toEqual([runIdOf(retry.json)]);
    expect(w.strandedRuns()).toEqual([]);
  });

  it("dispatches an unkeyed create the same way", async () => {
    const w = world();
    w.failNextWakes(1);
    const answer = await w.create();
    expect(answer.status).toBe(201);
    expect(w.dispatches.has(runIdOf(answer.json))).toBe(true);
    expect(w.strandedRuns()).toEqual([]);
  });
});
