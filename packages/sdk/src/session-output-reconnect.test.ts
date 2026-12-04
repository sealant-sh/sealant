/**
 * `session.output()` over SSE ends only when the control plane sends `end`. A body that stops
 * without it (a control-plane restart or deploy, a proxy cutting the connection) is a cut: the SDK
 * reconnects from the chunk after the last one it saw, and the session is not taken for exited.
 * Served by a real HTTP server standing in for the control plane.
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

const output = (sequence: number, text: string) =>
  `event: output\nid: ${sequence}\ndata: ${Buffer.from(text).toString("base64")}\n\n`;
const END = 'event: end\ndata: {"status":"exited","exitCode":0}\n\n';

/**
 * One answer to an output-stream request: an SSE body, a bare status (a restarting proxy), or a
 * body the test writes over time and may leave open (a half-open socket, a quiet session).
 */
type Answer =
  | { readonly sse: string }
  | { readonly status: number }
  | { readonly live: (response: ServerResponse) => void };

const json = (response: ServerResponse, body: unknown) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const serve = async (answers: Answer[]) => {
  const streams: { from: string | null; authorization: string | undefined }[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname === "/v1/workspaces/ws_1") return json(response, details);
    if (url.pathname === "/v1/sessions/ses_1") return json(response, sessionWire);
    if (url.pathname === "/v1/sessions/ses_1/output/stream") {
      streams.push({
        from: url.searchParams.get("from"),
        authorization: request.headers.authorization,
      });
      const answer = answers.shift() ?? { status: 503 };
      if ("status" in answer) {
        response.writeHead(answer.status);
        return response.end();
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      if ("live" in answer) return answer.live(response);
      return response.end(answer.sse);
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("expected TCP address");
  const client = new Sealant({
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKey: "key",
    ownerUserId: "alice",
  });
  const session = await (await client.workspaces.get("ws_1")).sessions.get("ses_1");
  return {
    session,
    streams,
    close: async () => {
      await client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

const textOf = async (
  chunks: AsyncIterable<{ readonly sequence: bigint; readonly data: Uint8Array }>,
) => {
  const seen: string[] = [];
  for await (const chunk of chunks)
    seen.push(`${chunk.sequence}:${Buffer.from(chunk.data).toString()}`);
  return seen;
};

describe("session.output() over SSE", () => {
  it("ends at the end frame, with one connection", async () => {
    const s = await serve([{ sse: output(1, "hi") + END }]);
    try {
      expect(await textOf(s.session.output())).toEqual(["1:hi"]);
      expect(s.streams).toEqual([{ from: "0", authorization: "Bearer key" }]);
    } finally {
      await s.close();
    }
  });

  it("reconnects from the next sequence when the body stops without an end frame", async () => {
    const s = await serve([
      { sse: output(1, "a") + output(2, "b") },
      { sse: output(3, "c") + END },
    ]);
    try {
      expect(await textOf(s.session.output())).toEqual(["1:a", "2:b", "3:c"]);
      expect(s.streams.map((stream) => stream.from)).toEqual(["0", "3"]);
    } finally {
      await s.close();
    }
  });

  it("keeps reconnecting while the control plane restarts, and resumes where it was", async () => {
    const s = await serve([
      { sse: output(1, "a") },
      { status: 502 },
      { status: 503 },
      { sse: output(2, "b") + END },
    ]);
    try {
      expect(await textOf(s.session.output())).toEqual(["1:a", "2:b"]);
      expect(s.streams.map((stream) => stream.from)).toEqual(["0", "2", "2", "2"]);
    } finally {
      await s.close();
    }
  });

  it("stops quietly, without reconnecting, when the caller aborts", async () => {
    const s = await serve([{ sse: output(1, "a") }]);
    try {
      const abort = new AbortController();
      const seen: bigint[] = [];
      for await (const chunk of s.session.output({ signal: abort.signal })) {
        seen.push(chunk.sequence);
        abort.abort();
      }
      expect(seen).toEqual([1n]);
      expect(s.streams).toHaveLength(1);
    } finally {
      await s.close();
    }
  });

  it("reopens a connection that goes silent past the idle timeout, from the next sequence", async () => {
    // The first connection sends one chunk, then nothing, and never closes: a half-open socket.
    const s = await serve([
      { live: (response) => response.write(output(1, "a")) },
      { sse: output(2, "b") + END },
    ]);
    try {
      const started = Date.now();
      expect(await textOf(s.session.output({ idleTimeoutMs: 150 }))).toEqual(["1:a", "2:b"]);
      expect(s.streams.map((stream) => stream.from)).toEqual(["0", "2"]);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await s.close();
    }
  });

  it("keeps a quiet connection whose heartbeats arrive inside the idle timeout", async () => {
    // Output, then heartbeats only for longer than the idle timeout, then more output and the end.
    const s = await serve([
      {
        live: (response) => {
          response.write(output(1, "a"));
          let beats = 0;
          const timer = setInterval(() => {
            beats += 1;
            if (beats < 8) {
              response.write(": heartbeat\n\n");
              return;
            }
            clearInterval(timer);
            response.end(output(2, "b") + END);
          }, 50);
        },
      },
    ]);
    try {
      expect(await textOf(s.session.output({ idleTimeoutMs: 200 }))).toEqual(["1:a", "2:b"]);
      expect(s.streams).toHaveLength(1);
    } finally {
      await s.close();
    }
  });
});

const skipped = (from: number, to: number) =>
  `event: skipped\ndata: ${JSON.stringify({ from: String(from), to: String(to) })}\n\n`;

describe("session.output() when the control plane names a gap or ends the stream", () => {
  it("marks the chunk after a skipped range, and a reconnect asks from after the gap", async () => {
    const s = await serve([
      { sse: output(1, "a") + skipped(2, 5) },
      { sse: output(5, "f") + skipped(6, 8) + END },
    ]);
    try {
      const chunks: Array<{ sequence: bigint; text: string; skippedFrom?: bigint }> = [];
      for await (const chunk of s.session.output()) {
        chunks.push({
          sequence: chunk.sequence,
          text: Buffer.from(chunk.data).toString(),
          ...(chunk.skippedFrom === undefined ? {} : { skippedFrom: chunk.skippedFrom }),
        });
      }
      expect(chunks).toEqual([
        { sequence: 1n, text: "a" },
        { sequence: 5n, text: "f", skippedFrom: 2n },
        // Output skipped just before the end: a chunk of no bytes says so.
        { sequence: 8n, text: "", skippedFrom: 6n },
      ]);
      expect(s.streams.map((stream) => stream.from)).toEqual(["0", "5"]);
    } finally {
      await s.close();
    }
  });

  it("throws the server's error frame at once, without reconnecting", async () => {
    const s = await serve([
      {
        sse:
          output(1, "a") +
          `event: error\ndata: ${JSON.stringify({ message: "The access token was revoked." })}\n\n`,
      },
    ]);
    try {
      const seen: string[] = [];
      const read = (async () => {
        for await (const chunk of s.session.output()) seen.push(Buffer.from(chunk.data).toString());
      })();
      await expect(read).rejects.toMatchObject({
        name: "SealantApiError",
        code: "SealantStreamRefusedError",
        reason: "revoked",
        message: "The access token was revoked.",
      });
      expect(seen).toEqual(["a"]);
      expect(s.streams).toHaveLength(1);
    } finally {
      await s.close();
    }
  });

  it.each([401, 403, 404])(
    "throws once a reconnect is refused with %i, instead of retrying",
    async (status) => {
      const s = await serve([{ sse: output(1, "a") }, { status }, { sse: output(2, "b") + END }]);
      try {
        const read = (async () => {
          for await (const chunk of s.session.output()) void chunk;
        })();
        await expect(read).rejects.toMatchObject({
          name: "SealantApiError",
          code: "SealantStreamRefusedError",
          status,
        });
        expect(s.streams.map((stream) => stream.from)).toEqual(["0", "2"]);
      } finally {
        await s.close();
      }
    },
  );
});
