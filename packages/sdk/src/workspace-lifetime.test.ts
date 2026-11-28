/**
 * The workspace's lifetime surface: `runtimeDeadline()` maps the runtime's deadline (null where
 * there is none, or on a control plane that predates it); a readiness timeout on a handle
 * `create()` made requests a stop (and says only that); and `stop()` reports only what the
 * control plane observed. Driven against a stub contract client (no live API).
 */
import type { WorkspaceCaptureStatus, WorkspaceDetails } from "@sealant/api-contracts";
import {
  BudgetExceededError,
  WorkspaceInternalServerError,
  WorkspaceNotFoundError,
} from "@sealant/api-contracts";
import { Effect } from "effect";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type ControlPlaneClient, SealantApiClient } from "./effect/api-client.js";
import { READ_RETRY_BUDGET_MS } from "./effect/read-retry.js";
import type { SdkRuntime, SdkServices } from "./effect/runtime.js";
import { SealantApiError } from "./errors.js";
import type { SdkContext } from "./facade/context.js";
import { makeWorkspace, type WorkspaceInit } from "./facade/workspace.js";
import { resolveInternalConfig } from "./internal/config.js";

const details = (overrides: Partial<WorkspaceDetails> = {}): WorkspaceDetails => ({
  workspaceId: "ws_1",
  name: "t",
  ownerUserId: "local",
  status: "running",
  createdAt: "2026-09-27T10:00:00.000Z",
  updatedAt: "2026-09-27T10:00:00.000Z",
  ...overrides,
});

// The derived `ControlPlaneClient` surface is far wider; the narrowing cast is test-only.
const makeStub = (
  read: () => WorkspaceDetails,
  capture?: () => WorkspaceCaptureStatus | undefined,
) => {
  const stops: unknown[] = [];
  const recovers: unknown[] = [];
  const workspaces = {
    getWorkspace: () => Effect.sync(read),
    getWorkspaceCaptureStatus: () =>
      Effect.suspend(() => {
        const status = capture?.();
        return status === undefined
          ? Effect.fail(new Error("not a capture-sourced workspace"))
          : Effect.succeed(status);
      }),
    stopWorkspace: (request: { payload: { completion?: { executorId: string } } }) => {
      stops.push(request);
      const completion = request.payload.completion;
      return Effect.succeed({
        workspaceId: "ws_1",
        status: "stopped",
        ...(completion === undefined
          ? {}
          : {
              completion:
                completion.executorId === "microvm-1"
                  ? { outcome: "accepted" }
                  : { outcome: "ignored", detail: "names another executor" },
            }),
      });
    },
    recoverWorkspace: (request: unknown) => {
      recovers.push(request);
      return Effect.succeed({ workspaceId: "ws_1", state: "requested", recoverable: true });
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stubs only the client methods this test calls; HttpApiClient methods are generic over a response mode a stub cannot answer.
  return { client: { workspaces } as unknown as ControlPlaneClient, stops, recovers };
};

const makeReadStub = (read: () => Effect.Effect<WorkspaceDetails, unknown>) => {
  const workspaces = {
    getWorkspace: read,
    stopWorkspace: () => Effect.succeed({ workspaceId: "ws_1", status: "stopped" }),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stubs only the client methods this test calls; HttpApiClient methods are generic over a response mode a stub cannot answer.
  return { workspaces } as unknown as ControlPlaneClient;
};

const makeCtx = (client: ControlPlaneClient): SdkContext => ({
  runtime: {
    run: <A, E>(effect: Effect.Effect<A, E, SdkServices>): Promise<A> =>
      Effect.runPromise(Effect.provideService(effect, SealantApiClient, client)),
    dispose: () => Promise.resolve(),
  } satisfies SdkRuntime,
  config: resolveInternalConfig({ baseUrl: "http://stub.invalid" }),
});

const workspaceFor = (client: ControlPlaneClient, init: Partial<WorkspaceInit> = {}) =>
  makeWorkspace(makeCtx(client), { id: "ws_1", name: "t", status: "queued", ...init });

const RUNTIME = {
  adapter: "microvm" as const,
  resourceId: "microvm-1",
  reference: "microvm-1",
  status: "ready" as const,
};

describe("workspace.runtimeDeadline()", () => {
  it("returns the runtime's deadline", async () => {
    const { client } = makeStub(() =>
      details({ runtime: { ...RUNTIME, deadline: "2026-09-27T11:00:00.000Z" } }),
    );
    await expect(workspaceFor(client).runtimeDeadline()).resolves.toBe("2026-09-27T11:00:00.000Z");
  });

  it("is null for a runtime with no lifetime, an older control plane, or no runtime yet", async () => {
    const none = makeStub(() => details({ runtime: { ...RUNTIME, deadline: null } }));
    const older = makeStub(() => details({ runtime: RUNTIME }));
    const unlaunched = makeStub(() => details());
    await expect(workspaceFor(none.client).runtimeDeadline()).resolves.toBeNull();
    await expect(workspaceFor(older.client).runtimeDeadline()).resolves.toBeNull();
    await expect(workspaceFor(unlaunched.client).runtimeDeadline()).resolves.toBeNull();
  });
});

describe("workspace.ready() polling", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("looks again soon, so a workspace ready a moment later is answered a moment later", async () => {
    let reads = 0;
    const stub = makeStub(() =>
      (reads += 1) < 3 ? details({ status: "running" }) : details({ status: "ready" }),
    );
    const startedAt = Date.now();
    await workspaceFor(stub.client).ready();
    expect(reads).toBe(3);
    // Waits of 100 and 200 ms, where two fixed waits of 2 s used to pass.
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("retries transient transport and 5xx read failures until the workspace is ready", async () => {
    vi.useFakeTimers();
    const request = HttpClientRequest.get("http://stub.invalid/v1/workspaces/ws_1");
    const outcomes: Effect.Effect<WorkspaceDetails, unknown>[] = [
      Effect.succeed(details({ status: "running" })),
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, description: "socket hang up" }),
        }),
      ),
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.DecodeError({
            request,
            response: HttpClientResponse.fromWeb(
              request,
              new Response("bad gateway", { status: 502, headers: { "retry-after": "1" } }),
            ),
          }),
        }),
      ),
      Effect.fail(
        new WorkspaceInternalServerError({ message: "Database momentarily unavailable." }),
      ),
      Effect.succeed(details({ status: "ready" })),
    ];
    let reads = 0;
    const client = makeReadStub(() =>
      Effect.suspend(() => {
        reads += 1;
        return outcomes.shift() ?? Effect.succeed(details({ status: "ready" }));
      }),
    );

    const pending = workspaceFor(client).ready();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toMatchObject({ id: "ws_1" });
    expect(reads).toBe(5);
  });

  it("fails immediately on non-retryable 404 and 429 budget refusals without retrying", async () => {
    vi.useFakeTimers();
    for (const failure of [
      new WorkspaceNotFoundError({ message: "Workspace not found: ws_1" }),
      new BudgetExceededError({
        message: "Rate limit exceeded",
        budget: "owner",
        limit: 100,
        retryAfterSeconds: 30,
      }),
    ]) {
      let reads = 0;
      const client = makeReadStub(() =>
        Effect.suspend(() => {
          reads += 1;
          return Effect.fail(failure);
        }),
      );
      const outcome = workspaceFor(client)
        .ready()
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await outcome).toBeDefined();
      expect(reads).toBe(1);
    }
  });

  it("gives up after the retry budget on sustained 5xx errors and names the workspace", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const client = makeReadStub(() =>
      Effect.suspend(() => {
        reads += 1;
        return Effect.fail(new WorkspaceInternalServerError({ message: "Still down." }));
      }),
    );
    const outcome = workspaceFor(client)
      .ready()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    await vi.advanceTimersByTimeAsync(READ_RETRY_BUDGET_MS + 5_000);
    const error = await outcome;
    expect(error).toBeInstanceOf(SealantApiError);
    if (error instanceof SealantApiError) {
      expect(error.status).toBe(500);
      expect(error.message).toMatch(
        /^Reading workspace ws_1 failed \(read \d+ times\): Still down\.$/,
      );
    }
    expect(reads).toBe(6 + Math.floor((READ_RETRY_BUDGET_MS - 3_100) / 2_000));
  });

  it("bounds transient retries by readyTimeoutMs when shorter than the retry budget", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const client = makeReadStub(() =>
      Effect.suspend(() => {
        reads += 1;
        return Effect.fail(new WorkspaceInternalServerError({ message: "Down." }));
      }),
    );
    const outcome = workspaceFor(client)
      .ready({ readyTimeoutMs: 1_000 })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    await vi.advanceTimersByTimeAsync(2_000);
    const error = await outcome;
    expect(error).toBeInstanceOf(SealantApiError);
    // 100 + 200 + 400 = 700 ms; next backoff (800 ms) exceeds remaining 300 ms -> 4 reads total.
    expect(reads).toBe(4);
  });

  it("retries a transient transport failure while observing workspace.stop()", async () => {
    vi.useFakeTimers();
    const request = HttpClientRequest.get("http://stub.invalid/v1/workspaces/ws_1");
    let reads = 0;
    const client = makeReadStub(() =>
      Effect.suspend(() => {
        reads += 1;
        if (reads === 1) {
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: "reset" }),
            }),
          );
        }
        return Effect.succeed(details({ status: "stopped" }));
      }),
    );
    const pending = workspaceFor(client).stop();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toMatchObject({ state: "stopped" });
    expect(reads).toBe(2);
  });
});

describe("workspace.ready() timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const timeOut = async (init: Partial<WorkspaceInit>) => {
    vi.useFakeTimers();
    const stub = makeStub(() => details({ status: "running" }));
    const outcome = workspaceFor(stub.client, init)
      .ready()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    await vi.advanceTimersByTimeAsync(11 * 60 * 1_000);
    return { error: await outcome, stops: stub.stops };
  };

  it("requests a stop of a workspace this handle created before throwing, and says only that", async () => {
    const { error, stops } = await timeOut({ created: true });
    expect(error).toMatchObject({
      code: "workspace_ready_timeout",
      message: expect.stringContaining("A stop was requested"),
    });
    // An accepted request is not a stop: the message never claims one.
    expect(error).not.toMatchObject({ message: expect.stringMatching(/was stopped/) });
    expect(stops).toEqual([
      { params: { workspaceId: "ws_1" }, payload: { ownerUserId: expect.any(String) } },
    ]);
  });

  it("fails at once on a retained workspace: its executor ended and is kept for recovery", async () => {
    const stub = makeStub(() => details({ status: "retained" }));
    await expect(workspaceFor(stub.client).ready()).rejects.toMatchObject({
      code: "workspace_not_ready",
      message: expect.stringContaining('"retained"'),
    });
  });

  it("leaves a workspace it did not create alone", async () => {
    const { error, stops } = await timeOut({});
    expect(error).toMatchObject({ code: "workspace_ready_timeout" });
    expect(stops).toEqual([]);
  });
});

describe("workspace.ready() failure codes", () => {
  it.each([
    [
      "owner-map-unsupported",
      "owner-map-unsupported",
      "The image's sealantd does not restore files per person.",
    ],
    ["owner-map-unverified", "owner-map-unverified", "sealant could not read the image's probe."],
    // A Boat deployment with no resource gateway refused a workspace that may be linked.
    [
      "gateway-unavailable",
      "gateway-unavailable",
      "This deployment has no resource gateway for Boat",
    ],
    ["executor-launch-failed", "workspace_not_ready", "boom"],
  ])(
    "rejects a launch the control plane failed with %s as %s, with its reason",
    async (code, expected, message) => {
      const stub = makeStub(() => details({ status: "failed", error: { code, message } }));
      await expect(workspaceFor(stub.client).ready()).rejects.toMatchObject({
        code: expected,
        message: expect.stringContaining(message),
      });
    },
  );
});

describe("workspace.ready() by phase: an image build does not spend the readiness bound", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const MINUTE = 60 * 1_000;

  /** An image build at step 2/12 that last wrote output at `progressAt`. */
  const building = (progressAt: string, overrides: Partial<WorkspaceDetails> = {}) =>
    details({
      status: "running",
      phase: {
        name: "image-build",
        since: "2026-09-27T10:00:00.000Z",
        imageBuild: {
          step: 2,
          steps: 12,
          stepName: "RUN apt-get update && apt-get install -y zsh",
          progressAt,
          stallTimeoutMs: 10 * MINUTE,
        },
      },
      ...overrides,
    });
  const booting = () => details({ status: "running", phase: { name: "boot" } });

  /** Runs `ready()` under fake timers for `forMs`; the outcome is the handle or the error. */
  const readyFor = async (
    read: () => WorkspaceDetails,
    forMs: number,
    init: Partial<WorkspaceInit> = {},
    options?: Parameters<ReturnType<typeof workspaceFor>["ready"]>[0],
  ) => {
    vi.useFakeTimers();
    const stub = makeStub(read);
    let settled = false;
    const outcome = workspaceFor(stub.client, init)
      .ready(options)
      .then(
        (workspace) => workspace,
        (error: unknown) => error,
      )
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(forMs);
    return { outcome: settled ? await outcome : "pending", stops: stub.stops };
  };

  it("waits out a slow build that keeps moving, then boots (a 25-minute apt step on a slow mirror)", async () => {
    const start = Date.now();
    const read = () => {
      const elapsed = Date.now() - start;
      if (elapsed < 25 * MINUTE) return building(new Date().toISOString());
      if (elapsed < 25 * MINUTE + 5_000) return booting();
      return details({ status: "ready" });
    };
    const { outcome, stops } = await readyFor(read, 26 * MINUTE, { created: true });
    expect(outcome).toMatchObject({ id: "ws_1" });
    expect(stops).toEqual([]);
  });

  it("spends the readiness bound only outside the build: queued and booting", async () => {
    const start = Date.now();
    const read = () =>
      Date.now() - start < 30 * MINUTE ? building(new Date().toISOString()) : booting();
    // 30 minutes of build, then a boot that never answers: the 1-minute bound is spent booting.
    const early = await readyFor(read, 30 * MINUTE + 30_000, {}, { readyTimeoutMs: MINUTE });
    expect(early.outcome).toBe("pending");
    vi.useRealTimers();
    const late = await readyFor(read, 32 * MINUTE, {}, { readyTimeoutMs: MINUTE });
    expect(late.outcome).toMatchObject({
      code: "workspace_ready_timeout",
      message: expect.stringContaining("booting the workspace"),
    });
  });

  it("takes the readiness bound from create() when ready() names none", async () => {
    const { outcome } = await readyFor(booting, 2 * MINUTE, { readyTimeoutMs: MINUTE });
    expect(outcome).toMatchObject({ code: "workspace_ready_timeout" });
  });

  it("measures a stall on a clock that only moves forward, so a wall clock stepped 72 minutes stops nothing", async () => {
    // OrbStack resynced a VM's clock 72 minutes forward mid-build after its host slept; the build
    // had been quiet for 8 real minutes and was given up on as stalled for 80.
    const quiet = new Date().toISOString();
    const read = () => building(quiet);
    const started = readyFor(read, 4 * MINUTE, { created: true });
    const { stops } = await started;
    vi.setSystemTime(Date.now() + 72 * MINUTE);
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(stops).toEqual([]);
    // Past the bound on the forward-only clock, it is given up on as before.
    await vi.advanceTimersByTimeAsync(13 * MINUTE);
    expect(stops).toHaveLength(1);
  });

  it("gives up on a build that stopped reporting progress, naming the step, and stops it", async () => {
    const stuck = new Date().toISOString();
    const { outcome, stops } = await readyFor(() => building(stuck), 21 * MINUTE, {
      created: true,
    });
    expect(outcome).toMatchObject({
      code: "workspace_image_build_stalled",
      message: expect.stringContaining("at step 2/12 (RUN apt-get update"),
    });
    expect(stops).toHaveLength(1);
  });

  it("gives up on a build that never reports progress 20 minutes after it started", async () => {
    // A builder that reports none (Kubernetes, MicroVM), or a worker lost before its first write.
    const silent = () =>
      details({ status: "running", phase: { name: "image-build", since: "2026-09-27T10:00:00Z" } });
    const early = await readyFor(silent, 19 * MINUTE, { created: true });
    expect(early.outcome).toBe("pending");
    vi.useRealTimers();
    const late = await readyFor(silent, 21 * MINUTE, { created: true });
    expect(late.outcome).toMatchObject({
      code: "workspace_image_build_stalled",
      message: expect.stringContaining("since it started"),
    });
    expect(late.stops).toHaveLength(1);
  });

  it("is not reset by a reclaim whose worker also dies before its first write", async () => {
    const start = Date.now();
    // The first worker wrote once, then died; its job was reclaimed at 16 min (progress reset to
    // none) by a worker that never writes either.
    const firstWrite = new Date(start + 1_000).toISOString();
    const read = () =>
      Date.now() - start < 16 * MINUTE
        ? building(firstWrite)
        : details({ status: "running", phase: { name: "image-build" } });
    const { outcome } = await readyFor(read, 22 * MINUTE);
    expect(outcome).toMatchObject({ code: "workspace_image_build_stalled" });
  });

  it("keeps waiting when the reclaiming worker reports progress again", async () => {
    const start = Date.now();
    const read = () => {
      const elapsed = Date.now() - start;
      if (elapsed < 16 * MINUTE)
        return details({ status: "running", phase: { name: "image-build" } });
      if (elapsed < 40 * MINUTE) return building(new Date().toISOString());
      return details({ status: "ready" });
    };
    const { outcome } = await readyFor(read, 41 * MINUTE);
    expect(outcome).toMatchObject({ id: "ws_1" });
  });

  it("leaves a build that reports no progress to imageBuildTimeoutMs when the caller sets it", async () => {
    const silent = () => details({ status: "running", phase: { name: "image-build" } });
    const early = await readyFor(silent, 25 * MINUTE, {}, { imageBuildTimeoutMs: 30 * MINUTE });
    expect(early.outcome).toBe("pending");
    vi.useRealTimers();
    const late = await readyFor(silent, 31 * MINUTE, {}, { imageBuildTimeoutMs: 30 * MINUTE });
    expect(late.outcome).toMatchObject({ code: "workspace_image_build_timeout" });
  });

  it("fails with the build's own reason when the control plane fails a stalled build", async () => {
    const reason =
      "The workspace image build stopped making progress at step 2/12 (RUN apt-get update): it wrote nothing for 10 min.";
    const stub = makeStub(() =>
      details({ status: "failed", error: { code: "image-build-stalled", message: reason } }),
    );
    await expect(workspaceFor(stub.client).ready()).rejects.toMatchObject({
      code: "workspace_image_build_stalled",
      message: expect.stringContaining(reason),
    });
  });

  it("bounds the whole build when imageBuildTimeoutMs says so", async () => {
    const { outcome } = await readyFor(
      () => building(new Date().toISOString()),
      6 * MINUTE,
      {},
      { imageBuildTimeoutMs: 5 * MINUTE },
    );
    expect(outcome).toMatchObject({ code: "workspace_image_build_timeout" });
  });

  it("refuses a bound that is not a positive number", async () => {
    const stub = makeStub(() => details({ status: "ready" }));
    await expect(workspaceFor(stub.client).ready({ readyTimeoutMs: 0 })).rejects.toMatchObject({
      code: "invalid_options",
    });
  });

  it("reports the phase, and events() says when the build moves to another step", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const steps: readonly WorkspaceDetails[] = [
      details({ status: "queued", phase: { name: "queued" } }),
      building("2026-09-27T10:00:01.000Z"),
      building("2026-09-27T10:00:02.000Z"),
      building("2026-09-27T10:00:03.000Z", {
        phase: {
          name: "image-build",
          imageBuild: { step: 3, steps: 12, progressAt: "2026-09-27T10:00:03.000Z" },
        },
      }),
      booting(),
      details({ status: "ready" }),
    ];
    const stub = makeStub(() => steps[Math.min(reads++, steps.length - 1)] ?? booting());
    const workspace = workspaceFor(stub.client);
    const events: string[] = [];
    const done = (async () => {
      for await (const event of workspace.events()) events.push(`${event.type}: ${event.message}`);
    })();
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
    expect(events).toEqual([
      "status.queued: Workspace status: queued",
      "phase.queued: Waiting for a worker to take the launch",
      "status.running: Workspace status: running",
      "phase.image-build: Building the workspace image (step 2/12: RUN apt-get update && apt-get install -y zsh)",
      "phase.image-build: Building the workspace image (step 3/12)",
      "phase.boot: Booting the workspace",
      "status.ready: Workspace status: ready",
    ]);
    reads = 1;
    await expect(workspace.phase()).resolves.toMatchObject({
      name: "image-build",
      imageBuild: { step: 2, steps: 12 },
    });
  });
});

describe("workspace.stop()", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const CAPTURE: WorkspaceCaptureStatus = {
    epoch: 1,
    worktreeId: "wt_1",
    pending: 12,
    stagedBytes: 4096,
    uploadedObjects: 3,
    uploadedBytes: 2048,
    registered: 30,
    fenced: false,
    paused: false,
    refused: [],
  };

  const stopWith = async (stub: ReturnType<typeof makeStub>) => {
    vi.useFakeTimers();
    const outcome = workspaceFor(stub.client)
      .stop()
      .then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
    await vi.advanceTimersByTimeAsync(61_000);
    return outcome;
  };

  it("resolves stopped when a stop before the image was built cancelled the launch", async () => {
    const stub = makeStub(() => details({ status: "cancelled" }));
    await expect(workspaceFor(stub.client).stop()).resolves.toEqual({ state: "stopped" });
  });

  it("reports stopped for a launch whose build failed: no runtime ever ran", async () => {
    const stub = makeStub(() => details({ status: "failed" }));
    await expect(workspaceFor(stub.client).stop()).resolves.toEqual({ state: "stopped" });
  });

  it("resolves stopped once the runtime is gone", async () => {
    let reads = 0;
    const stub = makeStub(() => details({ status: (reads += 1) < 3 ? "ready" : "stopped" }));
    await expect(stopWith(stub)).resolves.toEqual({ result: { state: "stopped" } });
    expect(stub.stops).toHaveLength(1);
  });

  it("does not call a reachable capture queue a drain: stop requested", async () => {
    // The daemon answering capture.status says nothing about whether the server is draining (a
    // refused or abandoned drain answers too).
    const stub = makeStub(
      () => details({ status: "ready" }),
      () => CAPTURE,
    );
    await expect(stopWith(stub)).resolves.toEqual({
      result: { state: "requested", capture: { ...CAPTURE } },
    });
  });

  it("reports draining only when the control plane observed the drain moving", async () => {
    const drain = {
      state: "draining" as const,
      detail: "pending 12 · staged 4096 bytes",
      observedAt: "2026-09-27T10:00:30.000Z",
    };
    const stub = makeStub(
      () => details({ status: "ready", captureDrain: drain }),
      () => CAPTURE,
    );
    await expect(stopWith(stub)).resolves.toEqual({
      result: { state: "draining", drain, capture: { ...CAPTURE } },
    });
  });

  it("reports kept when the control plane will not remove the runtime", async () => {
    const drain = {
      state: "kept" as const,
      detail:
        "not saved · not confirmed · the daemon reports its final flush incomplete (ship-failed)",
    };
    const stub = makeStub(() => details({ status: "ready", captureDrain: drain }));
    await expect(stopWith(stub)).resolves.toEqual({ result: { state: "kept", drain } });
  });

  it("names the executor a kept drain is about, as the id a completion attestation uses", async () => {
    const stub = makeStub(() =>
      details({
        status: "ready",
        captureDrain: {
          state: "kept",
          detail: "not saved · retained · executor exited",
          executor: {
            runId: "run_1",
            adapter: "docker",
            resourceId: "container-1",
            reference: "sealant-run_1",
          },
        },
      }),
    );
    await expect(stopWith(stub)).resolves.toMatchObject({
      result: {
        state: "kept",
        drain: {
          executor: {
            runId: "run_1",
            kind: "docker",
            resourceId: "container-1",
            reference: "sealant-run_1",
          },
        },
      },
    });
  });

  it("reports a retained executor kept at once, without waiting out the stop (e2e 5)", async () => {
    // The executor ended with work not confirmed saved: the control plane keeps it for recovery
    // and this stop does not remove it. `retained` is what was observed; nothing is waited for.
    const drain = {
      state: "kept" as const,
      detail: "not saved · retained · executor exited",
      retained: {
        since: "2026-09-27T10:00:00.000Z",
        reason: "executor exited",
        recoverable: true,
        recoveryAttempts: 0,
      },
    };
    const stub = makeStub(() => details({ status: "retained", captureDrain: drain }));
    vi.useFakeTimers();
    const result = await workspaceFor(stub.client).stop();
    expect(result).toMatchObject({ state: "kept", drain: { retained: { recoverable: true } } });
  });

  it("reports the stop requested, never stopped, while termination is not observed", async () => {
    const saved = { state: "saved" as const, detail: "final flush complete" };
    const stub = makeStub(() => details({ status: "ready", captureDrain: saved }));
    await expect(stopWith(stub)).resolves.toEqual({
      result: { state: "requested", drain: saved },
    });
    const plain = makeStub(() => details({ status: "ready" }));
    await expect(stopWith(plain)).resolves.toEqual({ result: { state: "requested" } });
  });

  it("asks the control plane to discard unsaved captures only when told to, and reports what it did", async () => {
    const discarded = {
      state: "discarded" as const,
      detail: "unsaved captures discarded at the owner's request",
      discard: { requestedBy: "local", requestedAt: "2026-09-27T12:00:00.000Z" },
    };
    let reads = 0;
    const stub = makeStub(() =>
      (reads += 1) < 3
        ? details({ status: "ready", captureDrain: discarded })
        : details({ status: "stopped", captureDrain: discarded }),
    );
    vi.useFakeTimers();
    const outcome = workspaceFor(stub.client).stop({ discardUnsaved: true });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(outcome).resolves.toEqual({ state: "stopped" });
    expect(stub.stops).toEqual([
      {
        params: { workspaceId: "ws_1" },
        payload: { ownerUserId: expect.any(String), discardUnsaved: true },
      },
    ]);

    const plain = makeStub(() => details({ status: "stopped" }));
    await workspaceFor(plain.client).stop();
    expect(plain.stops).toEqual([
      { params: { workspaceId: "ws_1" }, payload: { ownerUserId: expect.any(String) } },
    ]);
  });
});

describe("workspace.stop({ completion }) and workspace.recover()", () => {
  it("sends the completion attestation and reports whether the control plane accepted it", async () => {
    const stub = makeStub(() => details({ status: "stopped" }));
    await expect(
      workspaceFor(stub.client).stop({
        completion: { captureN: 41, epoch: 3, executorId: "microvm-1" },
      }),
    ).resolves.toEqual({ state: "stopped", completion: { outcome: "accepted" } });
    expect(stub.stops).toEqual([
      {
        params: { workspaceId: "ws_1" },
        payload: {
          ownerUserId: expect.any(String),
          completion: { captureN: 41, epoch: 3, executorId: "microvm-1" },
        },
      },
    ]);
    await expect(
      workspaceFor(stub.client).stop({ completion: { captureN: 1, epoch: 1, executorId: "x" } }),
    ).resolves.toEqual({
      state: "stopped",
      completion: { outcome: "ignored", detail: "names another executor" },
    });
  });

  it("names the launch the seal is about (decision 5)", async () => {
    const stub = makeStub(() => details({ status: "stopped" }));
    await workspaceFor(stub.client).stop({
      completion: { captureN: 41, epoch: 3, executorId: "microvm-1", launchId: "launch_1" },
    });
    expect(stub.stops).toEqual([
      {
        params: { workspaceId: "ws_1" },
        payload: {
          ownerUserId: expect.any(String),
          completion: { captureN: 41, epoch: 3, executorId: "microvm-1", launchId: "launch_1" },
        },
      },
    ]);
  });

  it("captureDrain() reads the drain and retention without stopping anything", async () => {
    const drain = {
      state: "kept" as const,
      detail: "not saved · retained · executor exited",
      observedAt: "2026-09-27T10:00:30.000Z",
      preservationStartsAt: "2026-09-27T10:05:00.000Z",
      discard: { requestedBy: "user_owner", requestedAt: "2026-09-27T10:01:00.000Z" },
      retained: {
        since: "2026-09-27T10:00:00.000Z",
        reason: "executor exited",
        recoverable: true,
        recoveryAttempts: 2,
        nextRecoveryAt: "2026-09-27T10:00:40.000Z",
        lastRecoveryError: "exited 75",
      },
      executor: {
        runId: "run_1",
        adapter: "docker",
        resourceId: "container-1",
        reference: "sealant-run_1",
        launchId: "launch-1",
      },
      completion: {
        executorId: "container-1",
        epoch: 3,
        captureN: 41,
        attestedAt: "2026-09-27T10:02:00.000Z",
        launchId: "launch-1",
      },
    };
    const stub = makeStub(() => details({ status: "retained", captureDrain: drain }));
    expect(await workspaceFor(stub.client).captureDrain()).toEqual({
      ...drain,
      executor: {
        runId: "run_1",
        kind: "docker",
        resourceId: "container-1",
        reference: "sealant-run_1",
        launchId: "launch-1",
      },
    });
    expect(stub.stops).toEqual([]);

    const none = makeStub(() => details({ status: "ready" }));
    expect(await workspaceFor(none.client).captureDrain()).toBeNull();
  });

  it("asks the control plane to recover the retained executor", async () => {
    const stub = makeStub(() => details({ status: "stopped" }));
    await expect(workspaceFor(stub.client).recover()).resolves.toEqual({
      state: "requested",
      recoverable: true,
    });
    expect(stub.recovers).toEqual([
      { params: { workspaceId: "ws_1" }, payload: { ownerUserId: expect.any(String) } },
    ]);
  });
});
