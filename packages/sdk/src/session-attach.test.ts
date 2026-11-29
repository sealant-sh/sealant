/**
 * `session.attach()` through the Promise facade, against a real HTTP and WebSocket server: input
 * and signals go up in the order they were sent, output comes down across a cut socket with
 * nothing repeated, and `exit` and `closed` say how the session ended.
 */
import { createServer, type ServerResponse } from "node:http";

import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type RawData, type WebSocket as ServerSocket } from "ws";

import { Sealant } from "./index.js";

const now = "2026-11-29T00:00:00.000Z";
const details = {
  workspaceId: "ws_1",
  name: "test",
  ownerUserId: "alice",
  status: "ready",
  createdAt: now,
  updatedAt: now,
};
const sessionWire = {
  sessionId: "ses_1",
  workspaceId: "ws_1",
  runId: "run_1",
  ownerUserId: "alice",
  status: "running",
  argv: ["mcp-server"],
  cols: 80,
  rows: 24,
  mode: "pipe",
  outputHighWater: "0",
  createdAt: now,
};

const json = (response: ServerResponse, body: unknown) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

interface Upgrade {
  readonly url: URL;
  readonly socket: ServerSocket;
  readonly frames: string[];
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const serve = async () => {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/v1/workspaces/ws_1") return json(response, details);
    if (path === "/v1/sessions/ses_1") return json(response, sessionWire);
    response.writeHead(404);
    response.end();
  });
  const wss = new WebSocketServer({ server });
  const upgrades: Upgrade[] = [];
  const waiting: ((upgrade: Upgrade) => void)[] = [];
  wss.on("connection", (socket, request) => {
    const upgrade = {
      url: new URL(request.url ?? "/", "http://localhost"),
      socket,
      frames: [] as string[],
    };
    socket.on("message", (data: RawData, binary: boolean) => {
      const text = Array.isArray(data)
        ? Buffer.concat(data).toString("utf8")
        : Buffer.from(new Uint8Array(data)).toString("utf8");
      upgrade.frames.push(binary ? `bytes:${text}` : text);
    });
    upgrades.push(upgrade);
    waiting.shift()?.(upgrade);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("expected TCP address");
  const client = new Sealant({
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    ownerUserId: "alice",
  });
  closers.push(async () => {
    await client.close();
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const nextUpgrade = (index: number) =>
    upgrades[index] === undefined
      ? new Promise<Upgrade>((resolve) => waiting.push(resolve))
      : Promise.resolve(upgrades[index]);
  return { client, nextUpgrade };
};

const until = async (check: () => boolean) => {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("condition never held");
};

describe("session.attach()", () => {
  it("sends input and signals in order, follows a cut, and reports the session's end", async () => {
    const { client, nextUpgrade } = await serve();
    const session = await (await client.workspaces.get("ws_1")).sessions.get("ses_1");
    const attachment = await session.attach();
    const first = await nextUpgrade(0);
    expect(first.url.searchParams.get("ownerUserId")).toBe("alice");

    attachment.send('{"jsonrpc":"2.0","id":1}\n');
    attachment.signal(2);
    attachment.send("after the signal\n");
    await until(() => first.frames.length === 3);
    expect(first.frames).toEqual([
      'bytes:{"jsonrpc":"2.0","id":1}\n',
      JSON.stringify({ t: "signal", signal: 2 }),
      "bytes:after the signal\n",
    ]);

    first.socket.send(JSON.stringify({ t: "seq", sequence: "0" }));
    first.socket.send(Buffer.from("one"));
    const output = attachment.output[Symbol.asyncIterator]();
    expect(new TextDecoder().decode((await output.next()).value)).toBe("one");

    // Cut without `end`: the attachment reopens from sequence 1.
    first.socket.close(1011);
    const second = await nextUpgrade(1);
    expect(second.url.searchParams.get("fromSequence")).toBe("1");
    second.socket.send(JSON.stringify({ t: "seq", sequence: "1" }));
    second.socket.send(Buffer.from("two"));
    second.socket.send(JSON.stringify({ t: "end", status: "exited", exitCode: 0 }));
    second.socket.close(1000);

    expect(new TextDecoder().decode((await output.next()).value)).toBe("two");
    expect((await output.next()).done).toBe(true);
    await expect(attachment.exit).resolves.toEqual({ status: "exited", exitCode: 0 });
    await expect(attachment.closed).resolves.toBe("end");
  });

  it("closes the socket when the client closes", async () => {
    const { client, nextUpgrade } = await serve();
    const session = await (await client.workspaces.get("ws_1")).sessions.get("ses_1");
    const attachment = await session.attach();
    const upgrade = await nextUpgrade(0);
    const closed = new Promise<number>((resolve) => upgrade.socket.on("close", resolve));
    await client.close();
    await expect(closed).resolves.toBe(1000);
    await expect(attachment.closed).resolves.toBe("closed");
  });

  it("closes the socket on close(), leaving the session running", async () => {
    const { client, nextUpgrade } = await serve();
    const session = await (await client.workspaces.get("ws_1")).sessions.get("ses_1");
    const attachment = await session.attach({ from: 4n });
    const upgrade = await nextUpgrade(0);
    expect(upgrade.url.searchParams.get("fromSequence")).toBe("4");
    const closed = new Promise<number>((resolve) => upgrade.socket.on("close", resolve));
    attachment.close();
    await expect(closed).resolves.toBe(1000);
    await expect(attachment.closed).resolves.toBe("closed");
    await expect(attachment.exit).resolves.toBeNull();
  });
});
