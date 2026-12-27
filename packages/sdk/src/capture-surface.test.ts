/**
 * Unit tests for the workspace capture surface (`workspace.capture.flush()` / `.replan()`): the
 * ops' call shapes and the facade's wire → public mapping, driven against a stub contract client
 * (no live API).
 */
import {
  workspaceCaptureStatusSchema,
  type WorkspaceCaptureReplanned,
  type WorkspaceCaptureStatus,
} from "@sealant/api-contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import type { ControlPlaneClient } from "./effect/api-client/service.js";
import type { SdkContext } from "./facade/context.js";
import { makeWorkspace } from "./facade/workspace.js";
import { resolveInternalConfig } from "./internal/config.js";
import { stubRuntime } from "./stub-runtime.fixture.js";

const STATUS: WorkspaceCaptureStatus = {
  epoch: 3,
  worktreeId: "wt_1",
  pending: 0,
  stagedBytes: 0,
  uploadedObjects: 2,
  uploadedBytes: 4096,
  registered: 2,
  fenced: false,
  paused: false,
};

/** What a root says of itself; `refused` is always present in the SDK's reading. */
const STATUS_OF_ROOT = { ...STATUS, refused: [] };

const REPLANNED: WorkspaceCaptureReplanned = {
  worktreeId: "wt_2",
  epoch: 4,
  filesWritten: 9,
  bytesWritten: 213_000,
  filesSkipped: 418,
  bytesSkipped: 1_510_000,
  removed: 1,
  unchanged: false,
};

interface StubCalls {
  flush: unknown[];
  status: unknown[];
  replan: unknown[];
}

interface StubHandlers {
  readonly flush?: () => WorkspaceCaptureStatus;
  readonly status?: () => WorkspaceCaptureStatus;
  readonly replan?: () => WorkspaceCaptureReplanned;
}

// The derived `ControlPlaneClient` surface is far wider; the narrowing cast is test-only.
const makeStub = (handlers: StubHandlers): { client: ControlPlaneClient; calls: StubCalls } => {
  const calls: StubCalls = { flush: [], status: [], replan: [] };
  const workspaces = {
    getWorkspaceCaptureStatus: (request: unknown) => {
      calls.status.push(request);
      return Effect.sync(() => (handlers.status ?? (() => STATUS))());
    },
    flushWorkspaceCapture: (request: unknown) => {
      calls.flush.push(request);
      return Effect.sync(() => (handlers.flush ?? (() => STATUS))());
    },
    replanWorkspaceCapture: (request: unknown) => {
      calls.replan.push(request);
      return Effect.sync(() => (handlers.replan ?? (() => REPLANNED))());
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stubs only the client methods this test calls; HttpApiClient methods are generic over a response mode a stub cannot answer.
  const client = { workspaces } as unknown as ControlPlaneClient;
  return { client, calls };
};

const makeCtx = (client: ControlPlaneClient): SdkContext => ({
  runtime: stubRuntime(client),
  config: resolveInternalConfig({ baseUrl: "http://stub.invalid" }),
});

const workspaceFor = (client: ControlPlaneClient) =>
  makeWorkspace(makeCtx(client), { id: "ws_1", name: "t", status: "ready" });

describe("workspace.capture", () => {
  it("flush() posts the owner to the workspace's flush endpoint and maps the status", async () => {
    const { client, calls } = makeStub({});
    const status = await workspaceFor(client).capture.flush();
    expect(calls.flush).toEqual([
      { params: { workspaceId: "ws_1" }, payload: { ownerUserId: "usr_local" } },
    ]);
    // An older control plane sends no `refused`: the SDK reads it as nothing refused.
    expect(status).toEqual({ ...STATUS, refused: [] });
    expect("headN" in status).toBe(false);
    expect("pendingBytes" in status).toBe(false);
  });

  it("flush(options) forwards kind, deadline and grace as given", async () => {
    const { client, calls } = makeStub({});
    const workspace = workspaceFor(client);
    await workspace.capture.flush({ kind: "final", deadlineMs: 55_000, graceMs: 30_000 });
    await workspace.capture.flush({ kind: "suspend" });
    await workspace.capture.flush({});
    expect(calls.flush).toEqual([
      {
        params: { workspaceId: "ws_1" },
        payload: { ownerUserId: "usr_local", kind: "final", deadlineMs: 55_000, graceMs: 30_000 },
      },
      { params: { workspaceId: "ws_1" }, payload: { ownerUserId: "usr_local", kind: "suspend" } },
      { params: { workspaceId: "ws_1" }, payload: { ownerUserId: "usr_local" } },
    ]);
  });

  it("status() reads the queue from the workspace's capture endpoint without flushing", async () => {
    const { client, calls } = makeStub({
      status: () => ({
        ...STATUS,
        headN: 12,
        pending: 4,
        refused: ["bulk"],
        pendingBytes: 1_048_576,
        pendingBulk: 1,
      }),
    });
    const status = await workspaceFor(client).capture.status();
    expect(calls.status).toEqual([
      { params: { workspaceId: "ws_1" }, query: { ownerUserId: "usr_local" } },
    ]);
    expect(calls.flush).toEqual([]);
    expect(status).toMatchObject({
      headN: 12,
      pending: 4,
      registered: 2,
      refused: ["bulk"],
      pendingBytes: 1_048_576,
      pendingBulk: 1,
    });
  });

  it("status() carries the daemon's account of its final flush, and leaves it absent when unreported", async () => {
    const reported = makeStub({
      status: () => ({ ...STATUS, complete: false, incompleteReason: "ship-failed" }),
    });
    expect(await workspaceFor(reported.client).capture.status()).toMatchObject({
      complete: false,
      incompleteReason: "ship-failed",
    });
    // A daemon that predates the field: absent, which a caller reads as not complete.
    const older = await workspaceFor(makeStub({}).client).capture.status();
    expect("complete" in older).toBe(false);
  });

  it("status() and flush() carry every field the daemon reports, snap failure included", async () => {
    const failing: WorkspaceCaptureStatus = {
      ...STATUS,
      refused: [],
      pendingBulk: 1,
      pendingBytes: 2048,
      complete: false,
      incompleteReason: "snapshot-failed",
      unreadable: 3,
      carried: 2,
      unreadablePaths: ["tree/a/deep", ".git/index.lock", "harness/x"],
      registerRefused: "missing-objects",
      registerRefusedN: 9,
      registerMissing: ["obj/ab12"],
      registerRefusals: 4,
      repairing: true,
      bulkBuilding: true,
      snaps: [
        {
          class: "small",
          snapsFailed: 12,
          lastSnapError: "File name too long (os error 36)",
          snapFailingSinceUnixMs: 1_757_760_000_000,
        },
        { class: "bulk", snapsFailed: 0 },
      ],
      lastSnapError: "File name too long (os error 36)",
      snapFailingSinceUnixMs: 1_757_760_000_000,
      snapsFailed: 12,
    };
    const { client } = makeStub({ status: () => failing, flush: () => failing });
    const workspace = workspaceFor(client);
    expect(await workspace.capture.status()).toEqual(failing);
    expect(await workspace.capture.flush({ kind: "final" })).toEqual(failing);
  });

  it("flush() forwards every field the wire carries: a consumer fails closed without them", async () => {
    // Every field of the wire schema, populated: nothing the control plane sends is dropped.
    const full: Required<WorkspaceCaptureStatus> = {
      ...STATUS,
      headN: 41,
      lastSnapUnixMs: 1_757_760_000_000,
      refused: ["bulk"],
      pendingBulk: 1,
      pendingBytes: 2048,
      complete: false,
      incompleteReason: "unreadable",
      unreadable: 3,
      carried: 2,
      unreadablePaths: ["tree/a"],
      registerRefused: "unrestorable",
      registerRefusedN: 9,
      registerMissing: ["obj/ab12"],
      registerRefusals: 4,
      repairing: true,
      bulkBuilding: true,
      snaps: [{ class: "small", snapsFailed: 1, lastSnapError: "EIO", snapFailingSinceUnixMs: 5 }],
      lastSnapError: "EIO",
      snapFailingSinceUnixMs: 5,
      snapsFailed: 1,
      origin: {
        epoch: 3,
        launch: "launch-1",
        bootId: "boot-1",
        bootGeneration: 1,
        observation: 12,
        headN: 41,
      },
      overdue: {
        step: "small snap › git cat-file --batch-check",
        startedUnixMs: 1_757_760_000_000,
        runningMs: 95_000,
        boundMs: 60_000,
      },
      ownerMap: true,
      roots: [
        { name: "", path: "/workspace/repo", status: STATUS_OF_ROOT },
        {
          name: "api",
          path: "/workspace/repo/api",
          status: { ...STATUS_OF_ROOT, worktreeId: "wt_api", fenced: true, refused: ["small"] },
        },
      ],
    };
    expect(Object.keys(full).toSorted()).toEqual(
      Object.keys(workspaceCaptureStatusSchema.fields).toSorted(),
    );
    const { client } = makeStub({ flush: () => full });
    const flushed = await workspaceFor(client).capture.flush({ kind: "final" });
    expect(flushed).toEqual(full);
  });

  it("status() leaves every field an older control plane does not send absent", async () => {
    const status = await workspaceFor(makeStub({}).client).capture.status();
    for (const key of [
      "unreadable",
      "carried",
      "unreadablePaths",
      "registerRefused",
      "registerRefusedN",
      "registerMissing",
      "registerRefusals",
      "repairing",
      "bulkBuilding",
      "snaps",
      "lastSnapError",
      "snapFailingSinceUnixMs",
      "snapsFailed",
      "origin",
      "overdue",
      "ownerMap",
      "roots",
    ]) {
      expect(key in status).toBe(false);
    }
  });

  it("replan() posts the owner to the workspace's replan endpoint and maps the counts", async () => {
    const { client, calls } = makeStub({});
    const replanned = await workspaceFor(client).capture.replan();
    expect(calls.replan).toEqual([
      { params: { workspaceId: "ws_1" }, payload: { ownerUserId: "usr_local" } },
    ]);
    expect(replanned).toEqual(REPLANNED);
    expect("headN" in replanned).toBe(false);
    expect("headCaptureId" in replanned).toBe(false);
  });

  it("replan() sends the owner map the claim expects, null for none, and nothing unasked", async () => {
    const { client, calls } = makeStub({});
    const workspace = workspaceFor(client);
    const expectedOwnerMap = { gid: 40000, worktreeUid: 40012, people: [{ id: "a", uid: 40012 }] };
    await workspace.capture.replan({ expectedOwnerMap });
    await workspace.capture.replan({ expectedOwnerMap: null });
    await workspace.capture.replan({});
    expect(calls.replan).toEqual([
      {
        params: { workspaceId: "ws_1" },
        payload: { ownerUserId: "usr_local", expectedOwnerMap },
      },
      {
        params: { workspaceId: "ws_1" },
        payload: { ownerUserId: "usr_local", expectedOwnerMap: null },
      },
      { params: { workspaceId: "ws_1" }, payload: { ownerUserId: "usr_local" } },
    ]);
  });

  it("replan() says what happened to each repository, and nothing when the plan names none", async () => {
    const repositories: WorkspaceCaptureReplanned["repositories"] = [
      {
        name: "api",
        path: "/workspace/repo/api",
        worktreeId: "wt_api",
        epoch: 2,
        outcome: "adopted",
        headN: 1,
        headCaptureId: "cap_1",
      },
      {
        name: "notes",
        path: "/workspace/repo/notes",
        worktreeId: "wt_notes",
        epoch: 1,
        outcome: "failed",
        errorCode: "not_a_repository",
        error: "/workspace/repo/notes is not a git repository",
      },
    ];
    const { client } = makeStub({ replan: () => ({ ...REPLANNED, repositories }) });
    expect((await workspaceFor(client).capture.replan()).repositories).toEqual(repositories);
    expect("repositories" in (await workspaceFor(makeStub({}).client).capture.replan())).toBe(
      false,
    );
  });

  it("replan() keeps the head fields and the idempotent flag when the daemon reports them", async () => {
    const { client } = makeStub({
      replan: () => ({
        ...REPLANNED,
        headN: 7,
        headCaptureId: "cap_7",
        filesWritten: 0,
        bytesWritten: 0,
        removed: 0,
        unchanged: true,
      }),
    });
    const replanned = await workspaceFor(client).capture.replan();
    expect(replanned).toMatchObject({
      headN: 7,
      headCaptureId: "cap_7",
      filesWritten: 0,
      unchanged: true,
    });
  });
});
