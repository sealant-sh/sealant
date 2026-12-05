/**
 * Unit tests for the run/start execution paths and `wait()` settling, driven against a stub
 * contract client (no live API): `start()` must return the live handle without polling, and
 * `wait()` must fetch the server-side captured changes once the run is terminal. `run()` and
 * `wait()` give up after 30 minutes unless told otherwise, and `wait()` stops when its signal
 * aborts.
 */
import type { Run as WireRun, RunChangesResponse } from "@sealant/api-contracts";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ControlPlaneClient } from "./effect/api-client/service.js";
import { runHarness, startHarness } from "./effect/run-harness.js";
import type { SdkContext } from "./facade/context.js";
import type { WorkspaceInit } from "./facade/workspace.js";
import { opencode } from "./harness.js";
import { resolveInternalConfig } from "./internal/config.js";
import { stubRuntime } from "./stub-runtime.fixture.js";

const wireRun = (status: WireRun["status"], overrides: Partial<WireRun> = {}): WireRun => ({
  runId: "run_1",
  workspaceId: "ws_1",
  ownerUserId: "usr_local",
  harnessId: "opencode",
  mode: "one-shot",
  status,
  createdAt: "2026-07-06T00:00:00.000Z",
  updatedAt: "2026-07-06T00:00:00.000Z",
  ...overrides,
});

const CHANGES: RunChangesResponse = {
  files: [{ path: "src/index.ts", change: "modified" }],
  diff: "diff --git a/src/index.ts b/src/index.ts\n",
};

interface StubCalls {
  createRun: number;
  getRun: number;
  getRunChanges: number;
}

interface StubHandlers {
  readonly createRun?: () => WireRun;
  readonly getRun?: () => WireRun;
  readonly getRunChanges?: () => RunChangesResponse;
}

/**
 * A stub for the contract-derived client covering only the endpoints these paths touch. The derived
 * `ControlPlaneClient` surface is far wider, so the narrowing cast is unavoidable here (test-only).
 */
const makeStub = (handlers: StubHandlers): { client: ControlPlaneClient; calls: StubCalls } => {
  const calls: StubCalls = { createRun: 0, getRun: 0, getRunChanges: 0 };
  const runs = {
    createRun: () => {
      calls.createRun += 1;
      return Effect.sync(() => (handlers.createRun ?? (() => wireRun("queued")))());
    },
    getRun: () => {
      calls.getRun += 1;
      return Effect.sync(() => (handlers.getRun ?? (() => wireRun("completed")))());
    },
    getRunChanges: () => {
      calls.getRunChanges += 1;
      return Effect.sync(() => (handlers.getRunChanges ?? (() => CHANGES))());
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stubs only the client methods this test calls; HttpApiClient methods are generic over a response mode a stub cannot answer.
  const client = { runs } as unknown as ControlPlaneClient;
  return { client, calls };
};

const makeCtx = (client: ControlPlaneClient): SdkContext => ({
  runtime: stubRuntime(client),
  config: resolveInternalConfig({ baseUrl: "http://stub.invalid" }),
});

const WORKSPACE: WorkspaceInit = { id: "ws_1", name: "t", status: "ready", harness: opencode() };

describe("harness.start()", () => {
  it("returns the live handle immediately without polling or fetching changes", async () => {
    const { client, calls } = makeStub({});
    const run = await startHarness(makeCtx(client), WORKSPACE, "fix the test");

    expect(run.id).toBe("run_1");
    expect(run.result.status).toBe("queued");
    expect(calls).toEqual({ createRun: 1, getRun: 0, getRunChanges: 0 });
    // Nothing captured yet on a live handle.
    expect(run.changes.files).toEqual([]);
  });

  it("a handle without a client harness reads the spec and defers command construction server-side", async () => {
    // Re-fetched handles (workspaces.get) carry no harness value: the SDK reads the workspace's
    // own spec for the harness id and registers the run WITHOUT a command — the control plane
    // constructs the invocation (the server-side invoke-knowledge migration).
    const seen: Array<Record<string, unknown>> = [];
    const { client } = makeStub({});
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stubs only the client methods this test calls; HttpApiClient methods are generic over a response mode a stub cannot answer.
    const clientWithWorkspace = {
      ...client,
      runs: {
        ...client.runs,
        createRun: ({ payload }: { payload: Record<string, unknown> }) => {
          seen.push(payload);
          return Effect.sync(() => wireRun("queued"));
        },
      },
      workspaces: {
        getWorkspace: () =>
          Effect.sync(() => ({
            workspaceId: "ws_1",
            name: "t",
            ownerUserId: "usr_local",
            status: "ready",
            createdAt: "2026-07-06T00:00:00.000Z",
            updatedAt: "2026-07-06T00:00:00.000Z",
            spec: { harness: { id: "opencode" } },
          })),
      },
    } as unknown as ControlPlaneClient;

    const handleWithoutHarness: WorkspaceInit = { id: "ws_1", name: "t", status: "ready" };
    const run = await startHarness(makeCtx(clientWithWorkspace), handleWithoutHarness, "p");
    expect(run.id).toBe("run_1");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.["harnessId"]).toBe("opencode");
    expect(seen[0]?.["prompt"]).toBe("p");
    expect(seen[0]?.["command"]).toBeUndefined();
  });

  it("rejects when neither the handle nor the workspace spec names a harness", async () => {
    const { client } = makeStub({});
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stubs only the client methods this test calls; HttpApiClient methods are generic over a response mode a stub cannot answer.
    const clientWithSpeclessWorkspace = {
      ...client,
      workspaces: {
        getWorkspace: () =>
          Effect.sync(() => ({
            workspaceId: "ws_1",
            name: "t",
            ownerUserId: "usr_local",
            status: "ready",
            createdAt: "2026-07-06T00:00:00.000Z",
            updatedAt: "2026-07-06T00:00:00.000Z",
          })),
      },
    } as unknown as ControlPlaneClient;
    const handleWithoutHarness: WorkspaceInit = { id: "ws_1", name: "t", status: "ready" };
    await expect(
      startHarness(makeCtx(clientWithSpeclessWorkspace), handleWithoutHarness, "p"),
    ).rejects.toThrow(/no harness/);
  });

  it("wait() settles the handle: polls to terminal, then fetches the captured changes", async () => {
    const { client, calls } = makeStub({
      getRun: () => wireRun("completed", { exitCode: 0 }),
    });
    const started = await startHarness(makeCtx(client), WORKSPACE, "fix the test");

    const settled = await started.wait();
    expect(settled.result.status).toBe("completed");
    expect(settled.result.outcome).toBe("completed");
    expect(settled.changes.files).toEqual([{ path: "src/index.ts", change: "modified" }]);
    await expect(settled.changes.diff()).resolves.toBe(CHANGES.diff);
    expect(calls.getRunChanges).toBe(1);
  });
});

describe("harness.run()", () => {
  it("blocks until terminal and carries the captured changes inline", async () => {
    const { client, calls } = makeStub({
      getRun: () => wireRun("completed", { exitCode: 0 }),
    });
    const run = await runHarness(makeCtx(client), WORKSPACE, "fix the test");

    expect(run.result.status).toBe("completed");
    expect(run.changes.files).toEqual([{ path: "src/index.ts", change: "modified" }]);
    await expect(run.changes.diff()).resolves.toBe(CHANGES.diff);
    expect(calls).toEqual({ createRun: 1, getRun: 1, getRunChanges: 1 });

    // Already settled: wait() must not refetch the changes.
    const settled = await run.wait();
    expect(settled.changes.files).toEqual(run.changes.files);
    expect(calls.getRunChanges).toBe(1);
  });
});

const MINUTE = 60 * 1_000;

describe("how long a run is waited on", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("run() gives up after 30 minutes by default, and with Infinity waits for the run", async () => {
    let status: WireRun["status"] = "running";
    const { client } = makeStub({ getRun: () => wireRun(status) });
    const ctx = makeCtx(client);

    const bounded = runHarness(ctx, WORKSPACE, "build it").catch((error: unknown) => error);
    const unbounded = runHarness(ctx, WORKSPACE, "build it", { timeoutMs: Infinity });
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    expect(await bounded).toMatchObject({
      name: "SealantTimeoutError",
      code: "run_timeout",
      timeoutMs: 30 * MINUTE,
    });

    await vi.advanceTimersByTimeAsync(14 * MINUTE);
    status = "completed";
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await unbounded).result.status).toBe("completed");
  });

  it("wait() gives up after 30 minutes by default, and with Infinity waits for the run", async () => {
    let status: WireRun["status"] = "running";
    const { client } = makeStub({ getRun: () => wireRun(status) });
    const started = await startHarness(makeCtx(client), WORKSPACE, "build it");

    const bounded = started.wait().catch((error: unknown) => error);
    const unbounded = started.wait({ timeoutMs: Infinity });
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    expect(await bounded).toMatchObject({
      name: "SealantTimeoutError",
      code: "run_wait_timeout",
      timeoutMs: 30 * MINUTE,
    });

    await vi.advanceTimersByTimeAsync(14 * MINUTE);
    status = "completed";
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect((await unbounded).result.status).toBe("completed");
  });

  it("wait() rejects with the signal's reason as soon as it aborts", async () => {
    const { client } = makeStub({ getRun: () => wireRun("running") });
    const started = await startHarness(makeCtx(client), WORKSPACE, "build it");
    const abort = new AbortController();

    const waiting = started.wait({ signal: abort.signal }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(MINUTE);
    abort.abort();

    expect(await waiting).toMatchObject({ name: "AbortError" });
  });
});
