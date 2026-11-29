/**
 * `POST /v1/runs` with an `idempotency-key`: a retry of a create whose answer was lost answers the
 * run the first create made, starting nothing, spending no budget and enqueuing nothing; a key
 * reused for another workspace is refused; and a create that loses a race to another with the same
 * key answers the winner's run. Served through the real `ControlPlaneAPI` over stub repositories.
 */
import {
  RunRepo,
  WorkspaceRepo,
  type CreateRunOnceInput,
  type Run,
  type RunRepoService,
  type WorkspaceRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runRow, workspaceRow } from "@sealant/db/testing/rows";
import { TelemetryQuery } from "@sealant/telemetry";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { RunExecPublisherService } from "../../services/control-plane-capabilities.js";
import { serveControlPlane } from "../control-plane.fixture.js";
import { RunsHandlersLive } from "./runs.http-api.js";

const now = new Date("2026-11-29T00:00:00.000Z");
const earlierRun = runRow({
  id: "run_first",
  workspaceId: "ws_a",
  ownerUserId: "usr_a",
  harnessId: "opencode",
  prompt: "fix it",
  idempotencyKey: "key_1",
  createdAt: now,
  updatedAt: now,
});

const world = (options: { readonly stored?: Run; readonly racedBy?: Run } = {}) => {
  const calls: string[] = [];
  const keysCreated: string[] = [];
  const runs = fakeService<RunRepoService>({
    getRunByIdempotencyKey: (input: { ownerUserId: string; idempotencyKey: string }) =>
      Effect.sync(() => {
        calls.push("getRunByIdempotencyKey");
        const stored = options.stored;
        return stored !== undefined &&
          stored.ownerUserId === input.ownerUserId &&
          stored.idempotencyKey === input.idempotencyKey
          ? stored
          : undefined;
      }),
    listRuns: () => Effect.sync(() => (calls.push("listRuns"), [])),
    createRun: () => Effect.sync(() => (calls.push("createRun"), earlierRun)),
    createRunOnce: (input: CreateRunOnceInput) =>
      Effect.sync(() => {
        calls.push("createRunOnce");
        keysCreated.push(input.idempotencyKey);
        return options.racedBy === undefined
          ? {
              run: runRow({
                ...earlierRun,
                id: input.id,
                workspaceId: input.workspaceId,
                idempotencyKey: input.idempotencyKey,
              }),
              replayed: false,
            }
          : { run: options.racedBy, replayed: true };
      }),
  });
  const workspaces = fakeService<WorkspaceRepoService>({
    getWorkspaceById: (id: string) =>
      Effect.succeed(
        id === "ws_a" || id === "ws_b" ? workspaceRow({ id, ownerUserId: "usr_a" }) : undefined,
      ),
  });
  const { handler, dispose } = serveControlPlane({
    groups: ["runs"],
    handlers: RunsHandlersLive,
    provides: Layer.mergeAll(
      Layer.succeed(RunRepo, runs),
      Layer.succeed(WorkspaceRepo, workspaces),
      Layer.succeed(TelemetryQuery, fakeService({})),
      Layer.succeed(
        RunExecPublisherService,
        fakeService({
          publishRequested: async () => {
            calls.push("publishRequested");
          },
        }),
      ),
    ),
  });
  disposers.push(dispose);
  const create = async (body: { workspaceId: string }, key?: string) => {
    const response = await handler(
      new Request("http://localhost/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(key === undefined ? {} : { "idempotency-key": key }),
        },
        body: JSON.stringify({
          ...body,
          ownerUserId: "usr_a",
          harnessId: "opencode",
          mode: "one-shot",
          prompt: "fix it",
        }),
      }),
    );
    const json: unknown = await response.json();
    return { status: response.status, json };
  };
  return { calls, keysCreated, create };
};

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

describe("POST /v1/runs with an idempotency-key", () => {
  it("answers the run an earlier create with the key made, starting and spending nothing", async () => {
    const { calls, create } = world({ stored: earlierRun });
    const answer = await create({ workspaceId: "ws_a" }, "key_1");
    expect(answer.status).toBe(201);
    expect(answer.json).toMatchObject({ runId: "run_first", workspaceId: "ws_a" });
    // No budget read (listRuns), no write, nothing enqueued.
    expect(calls).toEqual(["getRunByIdempotencyKey"]);
  });

  it("creates the run with the key the first time, and enqueues it", async () => {
    const { calls, keysCreated, create } = world();
    const answer = await create({ workspaceId: "ws_a" }, "key_new");
    expect(answer.status).toBe(201);
    expect(keysCreated).toEqual(["key_new"]);
    expect(calls).toEqual([
      "getRunByIdempotencyKey",
      "listRuns",
      "createRunOnce",
      "publishRequested",
    ]);
  });

  it("answers the winner's run when a create with the same key won the race, enqueuing nothing", async () => {
    const { calls, create } = world({ racedBy: earlierRun });
    const answer = await create({ workspaceId: "ws_a" }, "key_1");
    expect(answer.status).toBe(201);
    expect(answer.json).toMatchObject({ runId: "run_first" });
    expect(calls).not.toContain("publishRequested");
  });

  it("refuses a key an earlier create used for a run in another workspace", async () => {
    const { calls, create } = world({ stored: earlierRun });
    const answer = await create({ workspaceId: "ws_b" }, "key_1");
    expect(answer.status).toBe(400);
    expect(answer.json).toMatchObject({ message: expect.stringMatching(/another workspace/) });
    expect(calls).toEqual(["getRunByIdempotencyKey"]);
  });

  it("without a key, creates through the unkeyed path", async () => {
    const { calls, create } = world({ stored: earlierRun });
    expect((await create({ workspaceId: "ws_a" })).status).toBe(201);
    expect(calls).toEqual(["listRuns", "createRun", "publishRequested"]);
  });
});
