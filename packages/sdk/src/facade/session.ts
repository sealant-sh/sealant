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
import type { SessionEnded, SessionWire } from "@sealant/api-contracts";
import { Deferred, Effect, Option, Stream } from "effect";

import { SealantConfig } from "../effect/config/service.js";
import {
  closeSessionOp,
  getSessionOp,
  getSessionOutputOp,
  resizeSessionOp,
  sendSessionInputOp,
  signalSessionOp,
} from "../effect/operations.js";
import type { SdkServices } from "../effect/runtime.js";
import { attachSession } from "../effect/sessions/attach.js";
import type { AttachedSession } from "../effect/sessions/service.js";
import { traceHeaders, type CallerTrace } from "../effect/trace.js";
import { SealantApiError, SealantBudgetExceededError } from "../errors.js";
import { resolveRequestPriority } from "../internal/config.js";
import { toSealantError } from "../internal/map-error.js";
import { pause } from "../internal/pause.js";
import type {
  InteractiveSession,
  InteractiveSessionStatus,
  RequestPriority,
  SessionAttachment,
  SessionAttachOptions,
  SessionExit,
  SessionOutputChunk,
} from "../types.js";
import { bindPolling, captureTrace, type Polling, type SdkContext } from "./context.js";

/**
 * The held-WebSocket attachment (the data plane), over the Effect SDK's attach: one socket, binary
 * frames are bytes both ways, text frames are control JSON (`resize`, `signal` up; `seq`, `error`,
 * `end` down). The owner rides the URL (`?ownerUserId=`; a service principal needs it *alongside*
 * its key) and the API key the upgrade's `Authorization` header, never the URL. A socket closed
 * without `end` is reopened from the record after the last one received.
 *
 * The attachment is one call held on the runtime until it ends, whichever way comes first: the
 * session's `end`, the socket given up on (cut too many times in a row), `close()`, or the
 * client's `close()`. Each releases the socket and settles `closed` and `exit` together; records
 * already received stay in `output` for a consumer still draining it. Frames are sent in order,
 * one at a time.
 */
const openAttachment = async (
  ctx: SdkContext,
  sessionId: string,
  options: SessionAttachOptions | undefined,
): Promise<SessionAttachment> => {
  const trace = captureTrace(ctx);
  const opened = Promise.withResolvers<AttachedSession>();
  const detach = Deferred.makeUnsafe<void>();
  // The session's end when it came first; `none` when the attachment ended without it.
  const held = ctx.runtime.run(
    Effect.scoped(
      Effect.gen(function* () {
        const config = yield* SealantConfig;
        const attached = yield* attachSession({
          baseUrl: config.baseUrl,
          sessionId,
          ownerUserId: ctx.config.hostLocal.ownerUserId,
          fromSequence: options?.from ?? 0n,
          token: Option.getOrUndefined(config.apiKey),
          maxReconnects: options?.maxReconnects,
        });
        opened.resolve(attached);
        // An attachment that gave up fails `exit`; its error reaches the consumer through
        // `output`, so here it only ends the attachment.
        return yield* Effect.raceFirst(
          Deferred.await(detach).pipe(Effect.as(Option.none<SessionEnded>())),
          attached.exit.pipe(
            Effect.map(Option.some),
            Effect.orElseSucceed(() => Option.none<SessionEnded>()),
          ),
        );
      }),
    ),
    trace,
  );
  const closed = Promise.withResolvers<"end" | "closed">();
  const exit = Promise.withResolvers<SessionExit | null>();
  // One frame at a time, in the order they were sent: a later keystroke never overtakes one that
  // waits for a reconnect.
  let detached = false;
  const settle = (ended: Option.Option<SessionEnded>) => {
    detached = true;
    if (Option.isSome(ended)) {
      const { status, exitCode, exitSignal } = ended.value;
      exit.resolve({
        status,
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(exitSignal === undefined ? {} : { exitSignal }),
      });
      closed.resolve("end");
    } else {
      exit.resolve(null);
      closed.resolve("closed");
    }
  };
  // Settled once the attachment's scope closed, however it ended.
  void held.then(settle, (error: unknown) => {
    opened.reject(error);
    settle(Option.none());
  });
  const attached = await opened.promise;

  let sending: Promise<unknown> = Promise.resolve();
  const enqueue = <E>(frame: Effect.Effect<void, E, SdkServices>) => {
    if (detached) return;
    sending = sending.then(() => ctx.runtime.run(frame, NO_TRACE)).catch(() => undefined);
  };

  return {
    send: (input) => enqueue(attached.write(input)),
    resize: (cols, rows) => enqueue(attached.resize(cols, rows)),
    signal: (signal) => enqueue(attached.signal(signal)),
    output: ctx.runtime.iterate(attached.output.pipe(Stream.map((chunk) => chunk.data))),
    closed: closed.promise,
    exit: exit.promise,
    close: () => {
      if (detached) return;
      detached = true;
      Deferred.doneUnsafe(detach, Effect.void);
    },
  };
};

/** A call made in no caller's trace: the attachment's frames and its end. */
const NO_TRACE: CallerTrace = { parent: undefined, tracer: undefined, tracestate: undefined };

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
 * `refused`: the endpoint answered with a status asking again cannot change (401, 403, 404, …),
 * or the server ended the stream with `error` (the token it was opened with lapsed); `error` says
 * which.
 */
type SseOutcome =
  | "ended"
  | "cut"
  | "unavailable"
  | { readonly kind: "refused"; readonly error: SealantApiError };

/** What the stream's route is called in its errors, as the Effect SDK names it. */
const OUTPUT_STREAM = "GET /v1/sessions/:sessionId/output/stream";

/** Statuses after which asking again could get another answer (as the Effect SDK's SSE client). */
const mayChange = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/** Records `from`..`to`-1 are gone (`event: skipped`); `undefined` for a frame that says nothing. */
const skippedTo = (data: string): bigint | undefined => {
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== "object" || parsed === null || !("to" in parsed)) return undefined;
    return typeof parsed.to === "string" && /^\d+$/.test(parsed.to) ? BigInt(parsed.to) : undefined;
  } catch {
    return undefined;
  }
};

/** The `message` of an `event: error` frame, or what it says when it has none. */
const streamErrorMessage = (data: string): string => {
  try {
    const parsed: unknown = JSON.parse(data);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "message" in parsed &&
      typeof parsed.message === "string"
    ) {
      return parsed.message;
    }
  } catch {
    // Not JSON: the generic message below.
  }
  return "The control plane ended the session's output stream.";
};

/**
 * How long one SSE connection may send nothing, not even a heartbeat, before it is taken for dead
 * and reopened: three of the control plane's 15-second heartbeats, as the Effect client's
 * `SSE_IDLE_TIMEOUT`.
 */
export const SSE_IDLE_TIMEOUT_MS = 45_000;

/** A read that gave up because the connection sent nothing for the idle timeout. */
const IDLE = Symbol("idle");

/** The next read of `reader`, or {@link IDLE} once `ms` pass with nothing read. */
const readWithin = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
): Promise<ReadableStreamReadResult<Uint8Array> | typeof IDLE> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<typeof IDLE>((resolve) => {
        timer = setTimeout(() => resolve(IDLE), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** One connection to the session's SSE output: its chunks, then how it ended. */
async function* streamOverSse(
  ctx: SdkContext,
  sessionId: string,
  from: bigint,
  signal: AbortSignal | undefined,
  priority: RequestPriority,
  trace: CallerTrace | undefined,
  idleTimeoutMs: number,
): AsyncGenerator<SessionOutputChunk | { readonly skippedTo: bigint }, SseOutcome> {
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
  if (!response.ok && !mayChange(response.status)) {
    const body = await response.text().catch(() => "");
    return {
      kind: "refused",
      error: new SealantApiError(
        `${OUTPUT_STREAM} answered ${response.status}${body.length > 0 ? `: ${body.slice(0, 200)}` : ""}`,
        { code: "SealantStreamRefusedError", status: response.status },
      ),
    };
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
      let read: ReadableStreamReadResult<Uint8Array> | typeof IDLE;
      try {
        // Every byte resets the wait, heartbeat comments included.
        read = await readWithin(reader, idleTimeoutMs);
      } catch {
        // The connection dropped mid-stream (or the caller aborted): not the session's end.
        return "cut";
      }
      // Silent past the idle timeout: a half-open socket that would otherwise hang the read
      // forever. Cut, so the caller reconnects from the chunk after the last one it saw.
      if (read === IDLE) {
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
        if (frame.event === "error") {
          // The token the stream was opened with lapsed: the server ends it with no `end`, and a
          // reconnect with that token is refused.
          return {
            kind: "refused",
            error: new SealantApiError(streamErrorMessage(frame.data), {
              code: "SealantStreamRefusedError",
              reason: "revoked",
            }),
          };
        }
        if (frame.event === "output" && frame.id !== undefined) {
          yield { sequence: BigInt(frame.id), data: decodeBase64(frame.data) };
        }
        if (frame.event === "skipped") {
          const to = skippedTo(frame.data);
          if (to !== undefined) yield { skippedTo: to };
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
      const idleTimeoutMs = options?.idleTimeoutMs ?? SSE_IDLE_TIMEOUT_MS;
      // A function, so the check reads the signal now: an abort lands while the loop awaits.
      const aborted = () => signal?.aborted === true;
      // Captured when output() is called: the generator's body first runs on the first next().
      const polling = bindPolling(ctx);
      const trace = polling.trace;
      async function* iterate(): AsyncGenerator<SessionOutputChunk> {
        let cursor = from;
        // Where output the server said is gone began, until the next chunk or the end says so.
        let skippedFrom: bigint | undefined;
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
            idleTimeoutMs,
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
              if ("skippedTo" in next.value) {
                // A reconnect asks from after the gap: the server said those records are gone.
                if (next.value.skippedTo > cursor) {
                  skippedFrom ??= cursor;
                  cursor = next.value.skippedTo;
                }
                continue;
              }
              // Replayed after a reconnect but already delivered: once is enough.
              if (next.value.sequence < cursor) continue;
              // Only a `skipped` frame names a gap: the record's sequences are not consecutive.
              const gapFrom = skippedFrom;
              skippedFrom = undefined;
              cursor = next.value.sequence + 1n;
              yield gapFrom === undefined ? next.value : { ...next.value, skippedFrom: gapFrom };
            }
          } finally {
            await frames.return("cut");
          }
          // Only an `end` frame says the session settled. A body that stops without one was cut,
          // and the session may still be running: reconnect from the cursor, which the sequence
          // keying makes seamless.
          if (outcome === "ended") {
            // Output skipped just before the end gets a chunk of its own: no bytes, so a reader
            // that counts sequences sees the gap.
            if (skippedFrom !== undefined) {
              yield { sequence: cursor, data: new Uint8Array(0), skippedFrom };
            }
            return;
          }
          if (aborted()) return;
          // The token lapsed, or a reconnect was refused for good: asking again changes nothing.
          // A first connection refused is an endpoint this server may not serve: poll instead.
          if (typeof outcome === "object" && (connected || outcome.error.reason === "revoked")) {
            throw outcome.error;
          }
          // An endpoint that never opened is a transport that cannot stream SSE (an older
          // server, a proxy, a fetch impl): poll instead.
          if ((outcome === "unavailable" || typeof outcome === "object") && !connected) break;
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
