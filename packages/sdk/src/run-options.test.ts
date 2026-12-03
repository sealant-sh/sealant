/**
 * `RunOptions` on `harness.run()` and `harness.start()`: the `idempotencyKey` goes out as the
 * `idempotency-key` header on the create (so a retried call answers the first run), and aborting
 * `signal` stops the call and rejects it with the signal's reason. Driven through the real client
 * against a scripted `fetch` (no live API).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { Sealant } from "./client.js";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const workspace = {
  workspaceId: "ws_1",
  name: "t",
  ownerUserId: "local",
  status: "ready",
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
  spec: { harness: { id: "opencode" } },
};

const run = (status: string) => ({
  runId: "run_1",
  workspaceId: "ws_1",
  ownerUserId: "local",
  harnessId: "opencode",
  mode: "one-shot",
  status,
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
});

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
}

// The wire client reads the global fetch once, when its layer is first built: install one
// fetch for the whole file and point it at each test's script.
let answer: (url: URL, method: string, signal: AbortSignal) => Promise<Response> = async () =>
  json({}, 500);
let recorded: Recorded[] = [];
beforeAll(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    recorded.push({ method: request.method, url, headers: request.headers });
    // Answer with the signal the client gave fetch. A `Request` built from `init` follows that
    // signal only while the GC keeps the Request's own controller, which nothing here holds:
    // collected mid-request, the copy's signal never aborts.
    return answer(url, request.method, init?.signal ?? request.signal);
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const scripted = (script: typeof answer) => {
  answer = script;
  recorded = [];
  return { requests: recorded, sealant: new Sealant({ baseUrl: "http://stub.invalid" }) };
};

const creates = (requests: readonly Recorded[]) =>
  requests.filter((request) => request.method === "POST" && request.url.pathname === "/v1/runs");

/** A response that never arrives: it settles only when the request is aborted. */
const hanging = (signal: AbortSignal) =>
  new Promise<Response>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

describe("RunOptions.idempotencyKey", () => {
  it("sends the key on the create, from run() and start()", async () => {
    const { sealant, requests } = scripted(async (url, method) =>
      method === "POST"
        ? json(run("queued"), 201)
        : url.pathname.startsWith("/v1/runs/")
          ? json(url.pathname.endsWith("/changes") ? { files: [], diff: "" } : run("completed"))
          : json(workspace),
    );
    const handle = await sealant.workspaces.get("ws_1");

    await handle.harness.start("fix it", { idempotencyKey: "key_start" });
    await handle.harness.run("fix it", { idempotencyKey: "key_run" });

    expect(creates(requests).map((request) => request.headers.get("idempotency-key"))).toEqual([
      "key_start",
      "key_run",
    ]);
  });

  it("sends no key when none is given", async () => {
    const { sealant, requests } = scripted(async (_url, method) =>
      method === "POST" ? json(run("queued"), 201) : json(workspace),
    );
    const handle = await sealant.workspaces.get("ws_1");
    await handle.harness.start("fix it");
    expect(creates(requests).map((request) => request.headers.has("idempotency-key"))).toEqual([
      false,
    ]);
  });
});

describe("RunOptions.signal", () => {
  it("an aborted run() stops waiting and rejects with the signal's reason", async () => {
    const controller = new AbortController();
    const { sealant, requests } = scripted(async (url, method) => {
      if (method === "POST") return json(run("queued"), 201);
      if (url.pathname === "/v1/runs/run_1") {
        // The run is accepted and going: abort while run() waits on it.
        controller.abort();
        return json(run("running"));
      }
      return json(workspace);
    });
    const handle = await sealant.workspaces.get("ws_1");

    const error = await handle.harness
      .run("fix it", { signal: controller.signal })
      .catch((caught: unknown) => caught);
    expect(error).toBe(controller.signal.reason);
    expect(error).toMatchObject({ name: "AbortError" });
    // Nothing more is read once it aborted, and the run was created once.
    const reads = requests.filter((request) => request.url.pathname === "/v1/runs/run_1").length;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(requests.filter((request) => request.url.pathname === "/v1/runs/run_1")).toHaveLength(
      reads,
    );
    expect(creates(requests)).toHaveLength(1);
  });

  it("an aborted start() cancels the create in flight and rejects with the caller's reason", async () => {
    const controller = new AbortController();
    const reason = new Error("the person closed the composer");
    // The signal each create was sent with: the client aborts it before start() rejects.
    const sent: AbortSignal[] = [];
    const { sealant } = scripted(async (_url, method, signal) => {
      if (method !== "POST") return json(workspace);
      sent.push(signal);
      setTimeout(() => controller.abort(reason), 10);
      return hanging(signal);
    });
    const handle = await sealant.workspaces.get("ws_1");

    await expect(handle.harness.start("fix it", { signal: controller.signal })).rejects.toBe(
      reason,
    );
    expect(sent.map((signal) => signal.aborted)).toEqual([true]);
  });

  it("a signal aborted before the call sends nothing", async () => {
    const { sealant, requests } = scripted(async () => json(workspace));
    const handle = await sealant.workspaces.get("ws_1");
    const signal = AbortSignal.abort();
    await expect(handle.harness.start("fix it", { signal })).rejects.toBe(signal.reason);
    expect(creates(requests)).toHaveLength(0);
  });
});
