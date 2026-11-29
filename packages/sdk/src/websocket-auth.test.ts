/**
 * Every WebSocket the SDK opens to the control plane (the terminal attach, the forward, the bounded
 * forward) sends the API key as the upgrade's `Authorization: Bearer` header and never in the URL,
 * where proxy and access logs would keep it. A real HTTP server records each upgrade request.
 */
import { createServer, type ServerResponse } from "node:http";

import { describe, expect, it } from "vitest";

import { Sealant } from "./index.js";

const now = "2026-11-05T00:00:00.000Z";
const details = {
  workspaceId: "ws_1",
  name: "test",
  ownerUserId: "alice",
  status: "ready",
  createdAt: now,
  updatedAt: now,
  spec: { harness: { id: "codex" } },
};
const sessionWire = {
  sessionId: "ses_1",
  workspaceId: "ws_1",
  runId: "run_1",
  ownerUserId: "alice",
  status: "running",
  argv: ["sh"],
  cols: 80,
  rows: 24,
  outputHighWater: "0",
  createdAt: now,
};

const KEY = "slt_websocket-key-marker";

const json = (response: ServerResponse, body: unknown) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const serve = async () => {
  const upgrades: { url: URL; authorization: string | undefined; protocol: string | undefined }[] =
    [];
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/v1/workspaces/ws_1") return json(response, details);
    if (path === "/v1/sessions/ses_1") return json(response, sessionWire);
    response.writeHead(404);
    response.end();
  });
  server.on("upgrade", (request, socket) => {
    upgrades.push({
      url: new URL(request.url ?? "/", "http://localhost"),
      authorization: request.headers.authorization,
      protocol: request.headers["sec-websocket-protocol"],
    });
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("expected TCP address");
  const client = new Sealant({
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKey: KEY,
    ownerUserId: "alice",
  });
  return {
    client,
    upgrades,
    close: async () => {
      await client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

describe("the SDK's WebSockets", () => {
  it("send the API key in the upgrade's Authorization header, never in the URL", async () => {
    const s = await serve();
    try {
      const workspace = await s.client.workspaces.get("ws_1");
      const session = await workspace.sessions.get("ses_1");
      // The server drops each upgrade, so every open fails; only what it was sent matters here.
      await session.attach().catch(() => undefined);
      await workspace.forward(3000).catch(() => undefined);
      await workspace.forward(3000, { flow: "bounded" }).catch(() => undefined);

      expect(s.upgrades.map(({ url }) => url.pathname)).toEqual([
        "/v1/sessions/ses_1/attach",
        "/v1/workspaces/ws_1/forward",
        "/v1/workspaces/ws_1/forward/v2",
      ]);
      for (const upgrade of s.upgrades) {
        expect(upgrade.authorization).toBe(`Bearer ${KEY}`);
        expect(upgrade.url.searchParams.get("ownerUserId")).toBe("alice");
        expect(upgrade.url.searchParams.has("token")).toBe(false);
        expect(upgrade.url.href).not.toContain(KEY);
      }
      expect(s.upgrades[2]?.protocol).toBe("sealant.forward.v2");
    } finally {
      await s.close();
    }
  });
});
