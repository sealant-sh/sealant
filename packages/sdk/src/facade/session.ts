/**
 * The `InteractiveSession` facade — a durable PTY session as the SDK exposes it.
 *
 * Sessions are platform resources: the PTY lives daemon-side and every verb here is a plain HTTP
 * call, so a handle can be dropped, the process restarted, and the session re-fetched by id from
 * any workspace handle. `output()` is the resumable read: it streams the session's RECORDED output
 * (byte-exact, redacted, sequence-keyed) over the SSE endpoint, falling back to polling the range
 * endpoint if the SSE transport is unavailable. The SSE `id` is the durable telemetry sequence, so
 * `from: lastChunk.sequence + 1n` resumes with no gap after any disconnect.
 */
import type { SessionWire } from "@sealant/api-contracts";
import { Predicate } from "effect";

import {
  closeSessionOp,
  getSessionOp,
  getSessionOutputOp,
  resizeSessionOp,
  sendSessionInputOp,
  signalSessionOp,
} from "../effect/operations.js";
import { traceHeaders, type CallerTrace } from "../effect/trace.js";
import { SealantBudgetExceededError } from "../errors.js";
import { resolveRequestPriority } from "../internal/config.js";
import { toSealantError } from "../internal/map-error.js";
import { pause } from "../internal/pause.js";
import { openControlPlaneWebSocket } from "../internal/websocket.js";
import type {
  InteractiveSession,
  InteractiveSessionStatus,
  RequestPriority,
  SessionAttachment,
  SessionAttachOptions,
  SessionOutputChunk,
} from "../types.js";
import { bindPolling, type Polling, type SdkContext } from "./context.js";

/**
 * Open the held-WebSocket terminal attachment (the data plane). One socket:
 * binary frames are PTY bytes in both directions, text frames are control
 * JSON (`{"t":"resize",...}` up, `{"t":"end"}` down). Auth rides the connect —
 * `?ownerUserId=` in the URL, the API key as the upgrade's `Authorization`
 * header (a service principal needs the owner assertion *and* its key) — and
 * never repeats per event.
 */
const openAttachment = (
  ctx: SdkContext,
  sessionId: string,
  options: SessionAttachOptions | undefined,
): Promise<SessionAttachment> => {
  const config = ctx.config;
  const url = new URL(`/v1/sessions/${sessionId}/attach`, config.baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("from", (options?.from ?? 0n).toString());
  // The owner assertion rides the URL; a service principal needs it *alongside* its key, which
  // rides the upgrade's Authorization header and never the URL.
  url.searchParams.set("ownerUserId", config.hostLocal.ownerUserId);

  return new Promise((resolve, reject) => {
    const ws = openControlPlaneWebSocket(url, config.apiKey);
    ws.binaryType = "arraybuffer";

    // Push-queue bridging WS message events to the pull-based async iterable.
    const pending: Uint8Array[] = [];
    let wake: (() => void) | undefined;
    let finished = false;
    const closedResolver = Promise.withResolvers<"end" | "closed">();
    const closed = closedResolver.promise;
    const finish = (reason: "end" | "closed") => {
      if (finished) {
        return;
      }
      finished = true;
      closedResolver.resolve(reason);
      wake?.();
    };

    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        try {
          const frame: unknown = JSON.parse(event.data);
          if (Predicate.isObject(frame) && frame["t"] === "end") {
            finish("end");
          }
        } catch {
          // Unknown text frame — ignore.
        }
        return;
      }
      // binaryType is "arraybuffer", so every binary frame arrives as an ArrayBuffer.
      if (event.data instanceof ArrayBuffer) pending.push(new Uint8Array(event.data));
      wake?.();
    });
    ws.addEventListener("close", () => finish("closed"));

    const output: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<Uint8Array>> => {
          for (;;) {
            const chunk = pending.shift();
            if (chunk !== undefined) {
              return { done: false, value: chunk };
            }
            if (finished) {
              return { done: true, value: undefined };
            }
            await new Promise<void>((r) => {
              wake = r;
            });
            wake = undefined;
          }
        },
      }),
    };

    const attachment: SessionAttachment = {
      send: (input) => {
        const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
        // Copy into a plain ArrayBuffer-backed view (WebSocket.send rejects SharedArrayBuffer views).
        ws.send(new Uint8Array(bytes).buffer);
      },
      resize: (cols, rows) => {
        ws.send(JSON.stringify({ t: "resize", cols, rows }));
      },
      output,
      closed,
      close: () => {
        finish("closed");
        ws.close();
      },
    };

    ws.addEventListener("open", () => resolve(attachment), { once: true });
    ws.addEventListener(
      "error",
      () => reject(new Error(`session attach failed: could not connect to ${url.host}`)),
      { once: true },
    );
  });
};

const OUTPUT_POLL_INTERVAL_MS = 250;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const decodeBase64 = (value: string): Uint8Array => {
  const buffer = Buffer.from(value, "base64");
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
};

/** Parse one SSE frame block ("event: ...\nid: ...\ndata: ...") into its fields. */
const parseSseFrame = (
  block: string,
): { event: string; id: string | undefined; data: string } | undefined => {
  let event = "message";
  let id: string | undefined;
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) {
      continue; // comment / keep-alive
    }
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("id:")) {
      id = line.slice(3).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0 && id === undefined) {
    return undefined;
  }
  return { event, id, data: dataLines.join("\n") };
};

/**
 * How one SSE connection ended. `ended`: the server sent `end`, so the session settled. `cut`: the
 * body stopped without `end` (a control-plane restart or deploy, a proxy timeout, a dropped
 * connection), so the session may still be running. `unavailable`: the endpoint could not be
 * opened at all (an older server, a proxy or fetch that does not stream, a refused request).
 */
type SseOutcome = "ended" | "cut" | "unavailable";

/** One connection to the session's SSE output: its chunks, then how it ended. */
async function* streamOverSse(
  ctx: SdkContext,
  sessionId: string,
  from: bigint,
  signal: AbortSignal | undefined,
  priority: RequestPriority,
  trace: CallerTrace | undefined,
): AsyncGenerator<SessionOutputChunk, SseOutcome> {
  const config = ctx.config;
  const fetchImpl = config.fetch ?? fetch;
  const url = new URL(`/v1/sessions/${sessionId}/output/stream`, config.baseUrl);
  url.searchParams.set("from", from.toString());
  url.searchParams.set("ownerUserId", config.hostLocal.ownerUserId);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: {
        accept: "text/event-stream",
        "x-sealant-request-priority": priority,
        ...traceHeaders(trace),
        ...(config.apiKey === undefined ? {} : { authorization: `Bearer ${config.apiKey}` }),
      },
      ...(signal === undefined ? {} : { signal }),
    });
  } catch {
    return "unavailable";
  }
  if (response.status === 429) {
    const body: unknown = await response.json().catch(() => undefined);
    const error = toSealantError(body);
    if (error instanceof SealantBudgetExceededError) throw error;
  }
  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    return "unavailable";
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    for (;;) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await reader.read();
      } catch {
        // The connection dropped mid-stream (or the caller aborted): not the session's end.
        return "cut";
      }
      if (read.done) {
        return "cut";
      }
      buffered += decoder.decode(read.value, { stream: true });
      for (;;) {
        const boundary = buffered.indexOf("\n\n");
        if (boundary === -1) {
          break;
        }
        const block = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);
        const frame = parseSseFrame(block);
        if (frame === undefined) {
          continue;
        }
        if (frame.event === "end") {
          return "ended";
        }
        if (frame.event === "output" && frame.id !== undefined) {
          yield { sequence: BigInt(frame.id), data: decodeBase64(frame.data) };
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * Reconnects after an SSE connection is cut, from the last chunk seen. The delay doubles with each
 * connection in a row that brought no output, up to `SSE_RECONNECT_MAX_DELAY_MS`; after
 * `SSE_RECONNECT_ATTEMPTS` of them (about half a minute, enough to ride out a control-plane
 * deploy) the output falls back to polling, which ends only when the session has exited or failed
 * and otherwise reports the error.
 */
const SSE_RECONNECT_ATTEMPTS = 10;
const SSE_RECONNECT_BASE_DELAY_MS = 250;
const SSE_RECONNECT_MAX_DELAY_MS = 5_000;

const reconnectDelay = (failures: number): number =>
  Math.min(SSE_RECONNECT_BASE_DELAY_MS * 2 ** failures, SSE_RECONNECT_MAX_DELAY_MS);

/** Poll-backed fallback: page the range endpoint until the session settles. */
async function* streamByPolling(
  ctx: SdkContext,
  sessionId: string,
  from: bigint,
  signal: AbortSignal | undefined,
  polling: Polling,
): AsyncGenerator<SessionOutputChunk> {
  let cursor = from;
  // The first page continues the caller's trace; every later one is a poll of its own, so a
  // session's output read this way never holds one trace open for the agent's whole life.
  let call = polling.run;
  for (;;) {
    if (signal?.aborted === true) {
      return;
    }
    const page = await call(
      getSessionOutputOp(sessionId, {
        ownerUserId: ctx.config.hostLocal.ownerUserId,
        from: cursor.toString(),
      }),
    );
    call = polling.poll;
    for (const chunk of page.chunks) {
      yield { sequence: BigInt(chunk.sequence), data: decodeBase64(chunk.dataBase64) };
    }
    cursor = BigInt(page.nextFrom);
    if (page.chunks.length === 0) {
      if (page.status === "exited" || page.status === "failed") {
        return;
      }
      await delay(OUTPUT_POLL_INTERVAL_MS);
    }
  }
}

export const makeInteractiveSession = (ctx: SdkContext, wire: SessionWire): InteractiveSession => {
  const sessionId = wire.sessionId;

  return {
    id: sessionId,
    workspaceId: wire.workspaceId,
    runId: wire.runId,
    mode: wire.mode ?? "pty",

    send: async (input) => {
      const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
      await ctx.runtime.run(
        sendSessionInputOp(sessionId, {
          ownerUserId: ctx.config.hostLocal.ownerUserId,
          dataBase64: Buffer.from(bytes).toString("base64"),
        }),
      );
    },

    output: (options) => {
      const from = options?.from ?? 0n;
      const signal = options?.signal;
      // A function, so the check reads the signal now: an abort lands while the loop awaits.
      const aborted = () => signal?.aborted === true;
      // Captured when output() is called: the generator's body first runs on the first next().
      const polling = bindPolling(ctx);
      const trace = polling.trace;
      async function* iterate(): AsyncGenerator<SessionOutputChunk> {
        let cursor = from;
        const priority = resolveRequestPriority(ctx.config.requestPriority);
        let connected = false;
        let failures = 0;
        for (;;) {
          // Only the first connection continues the caller's trace; a reconnect is its own.
          const frames = streamOverSse(
            ctx,
            sessionId,
            cursor,
            signal,
            priority,
            connected ? undefined : trace,
          );
          let outcome: SseOutcome;
          let delivered = false;
          try {
            for (;;) {
              const next = await frames.next();
              if (next.done === true) {
                outcome = next.value;
                break;
              }
              delivered = true;
              cursor = next.value.sequence + 1n;
              yield next.value;
            }
          } finally {
            await frames.return("cut");
          }
          // Only an `end` frame says the session settled. A body that stops without one was cut,
          // and the session may still be running: reconnect from the cursor, which the sequence
          // keying makes seamless.
          if (outcome === "ended" || aborted()) return;
          // An endpoint that never opened is a transport that cannot stream SSE (an older
          // server, a proxy, a fetch impl): poll instead.
          if (outcome === "unavailable" && !connected) break;
          connected = true;
          failures = delivered ? 0 : failures + 1;
          if (failures >= SSE_RECONNECT_ATTEMPTS) break;
          await pause(reconnectDelay(failures), signal);
          if (aborted()) return;
        }
        yield* streamByPolling(ctx, sessionId, cursor, signal, polling);
      }
      return iterate();
    },

    resize: async (cols, rows) => {
      await ctx.runtime.run(
        resizeSessionOp(sessionId, {
          ownerUserId: ctx.config.hostLocal.ownerUserId,
          cols,
          rows,
        }),
      );
    },

    signal: async (signalNumber) => {
      await ctx.runtime.run(
        signalSessionOp(sessionId, {
          ownerUserId: ctx.config.hostLocal.ownerUserId,
          signal: signalNumber,
        }),
      );
    },

    status: async (): Promise<InteractiveSessionStatus> => {
      const current = await ctx.runtime.run(
        getSessionOp(sessionId, ctx.config.hostLocal.ownerUserId),
      );
      return {
        status: current.status,
        ...(current.exitCode === undefined ? {} : { exitCode: current.exitCode }),
        ...(current.exitSignal === undefined ? {} : { exitSignal: current.exitSignal }),
        outputHighWater: BigInt(current.outputHighWater),
      };
    },

    close: async () => {
      await ctx.runtime.run(
        closeSessionOp(sessionId, { ownerUserId: ctx.config.hostLocal.ownerUserId }),
      );
    },

    attach: (options) => openAttachment(ctx, sessionId, options),
  };
};
