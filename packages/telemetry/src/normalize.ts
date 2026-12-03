import { createHash } from "node:crypto";

/**
 * Pure normalization + projection folds — NO Effect, fully unit-testable, separated from I/O
 * (mirrors the pure/IO split in packages/workspaces/src/sealantd/target.ts).
 *
 * `normalizeEnvelope` (ingest) and `eventRowToNormalized` (rebuild) both produce a `NormalizedEvent`,
 * and the projection derivations (`deriveTimelineRow` / `deriveScrollbackRow`) read ONLY from that
 * shape — so a projection built at ingest is byte-identical to one rebuilt from the log.
 */
import {
  describeArguments,
  type NewTelemetryEvent,
  type NewTelemetryScrollbackRow,
  type NewTelemetryTimelineRow,
  type TelemetryEvent,
} from "@sealant/db";
import { StreamKind } from "@sealant/runtime-client";
import type { EventEnvelope } from "@sealant/runtime-protocol";

import {
  bigintReplacer,
  type GapDetectionState,
  type LossSpanInput,
  type NormalizedEvent,
  type NormalizedScrollback,
  type PayloadCase,
} from "./types.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const asBigInt = (value: unknown): bigint => {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && value.length > 0) return BigInt(value);
  if (typeof value === "number") return BigInt(value);
  return 0n;
};

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const asNumber = (value: unknown): number => (typeof value === "number" ? value : 0);

/** Deep-clone a protobuf message value into a jsonb-safe object (bigints -> strings). */
const toJsonSafe = (value: unknown): Record<string, unknown> => {
  const cloned: unknown = JSON.parse(JSON.stringify(value ?? {}, bigintReplacer));
  return isRecord(cloned) ? cloned : {};
};

const STREAM_LABELS: ReadonlyMap<number, string> = new Map([
  [StreamKind.STDOUT, "stdout"],
  [StreamKind.STDERR, "stderr"],
  [StreamKind.STDIN, "stdin"],
  [StreamKind.PTY_OUTPUT, "pty-out"],
  [StreamKind.PTY_INPUT, "pty-in"],
]);

const streamLabel = (stream: number): string => STREAM_LABELS.get(stream) ?? `stream:${stream}`;

/**
 * A payload field as summary text. Well-formed payload fields are JSON scalars, which read as
 * `String` would; an object or array (never expected) reads as its JSON.
 */
const fieldText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  return JSON.stringify(value);
};

/**
 * A process's arguments are never stored. They can carry secrets (a token a script writes with
 * `printf`, a file's bytes in base64), and sealantd redacts output and terminal input, never argv.
 * The record keeps the executable, the argument count and each argument's length in UTF-8 bytes;
 * `args` stays, always empty, so a reader that decodes it keeps working.
 *
 * Idempotent: a payload already withheld (or one with no arguments) comes back unchanged. The
 * migration `stored_arguments_withheld` applies the same rule, in SQL, to rows stored earlier, and
 * its triggers apply it to every writer.
 */
export const withholdProcessArgs = (payload: Record<string, unknown>): Record<string, unknown> => {
  const args = payload.args;
  if (!Array.isArray(args) || args.length === 0) {
    return payload;
  }
  return { ...payload, args: [], ...describeArguments(args) };
};

/** How many arguments a `processStarted` payload had, whether or not they were withheld yet. */
const processArgCount = (payload: Record<string, unknown>): number => {
  if (typeof payload.argCount === "number") return payload.argCount;
  return Array.isArray(payload.args) ? payload.args.length : 0;
};

/** Human-readable one-line summary, computed ONLY from the stored jsonb payload (ingest == rebuild). */
export const summarize = (payloadCase: PayloadCase, payload: Record<string, unknown>): string => {
  switch (payloadCase) {
    case "ioChunk":
      return `${streamLabel(asNumber(payload.stream))} ${fieldText(payload.byteCount ?? "0")}B @${fieldText(payload.streamOffset ?? "0")}`;
    case "processStarted": {
      // Never the arguments themselves: only how many there were (see `withholdProcessArgs`).
      const argCount = processArgCount(payload);
      return `exec ${fieldText(payload.executable ?? "?")}${argCount === 0 ? "" : ` (${argCount} ${argCount === 1 ? "argument" : "arguments"} not recorded)`}`;
    }
    case "processExited":
      return `exit code=${payload.exitCode === undefined ? "?" : fieldText(payload.exitCode)}${payload.signal === undefined ? "" : ` signal=${fieldText(payload.signal)}`} reason=${fieldText(payload.reason ?? 0)}`;
    case "networkRequest":
      return `${fieldText(payload.method ?? "?")} ${fieldText(payload.host ?? "?")}:${fieldText(payload.port ?? 0)}${fieldText(payload.path ?? "")}${payload.status === undefined ? "" : ` -> ${fieldText(payload.status)}`}`;
    case "networkSourceObserved":
      return `observed ${fieldText(payload.host ?? "?")}:${fieldText(payload.port ?? 0)}`;
    case "fileChange":
      return `file kind=${fieldText(payload.kind ?? 0)} ${fieldText(payload.path ?? "")}`;
    case "fileDiffAvailable":
      return `diff +${fieldText(payload.added ?? 0)} ~${fieldText(payload.modified ?? 0)} -${fieldText(payload.deleted ?? 0)}`;
    case "fileSnapshotCompleted":
      return `snapshot ${fieldText(payload.root ?? "")} (${fieldText(payload.fileCount ?? 0)} files)`;
    case "fileWatchOverflow":
      return `watch overflow ${fieldText(payload.root ?? "")}`;
    case "runtimeStateChanged":
      return `runtime state=${fieldText(payload.state ?? 0)}${payload.reason === undefined ? "" : ` (${fieldText(payload.reason)})`}`;
    case "runtimeHeartbeat":
      return `heartbeat state=${fieldText(payload.state ?? 0)}`;
    case "telemetryDropped":
      return `dropped ${fieldText(payload.count ?? 0)} (${fieldText(payload.reason ?? "")})`;
    default:
      return "unknown event";
  }
};

/** Derive the scrollback projection seed from the (processId/sessionId + jsonb payload). */
export const deriveScrollback = (
  processId: string | undefined,
  sessionId: string | undefined,
  payloadCase: PayloadCase,
  payload: Record<string, unknown>,
): NormalizedScrollback | undefined => {
  if (payloadCase !== "ioChunk") {
    return undefined;
  }
  const transform = isRecord(payload.transform) ? payload.transform : undefined;
  return {
    processId,
    sessionId,
    stream: asNumber(payload.stream),
    streamOffset: asBigInt(payload.streamOffset),
    byteCount: asBigInt(payload.byteCount),
    contentAlgo: asString(payload.contentAlgo),
    contentHash: asString(payload.contentHash),
    redacted: transform?.redacted === true,
    truncated: transform?.truncated === true,
    coalesced: transform?.coalesced === true,
    originalByteCount:
      transform?.originalByteCount === undefined
        ? undefined
        : asBigInt(transform.originalByteCount),
    journalSequence:
      payload.journalSequence === undefined ? undefined : asBigInt(payload.journalSequence),
  };
};

/** Build the jsonb-safe `telemetry_events.payload` value for one envelope. */
const buildPayload = (env: EventEnvelope): Record<string, unknown> => {
  const p = env.payload;
  if (p.case === "ioChunk") {
    const io = p.value;
    const transform = io.transform;
    let contentAlgo: string | undefined;
    let contentHash: string | undefined;
    if (io.content !== undefined) {
      contentAlgo = "sha256";
      contentHash = createHash("sha256").update(io.content).digest("hex");
    } else if (io.artifact !== undefined) {
      contentAlgo = io.artifact.algo;
      contentHash = io.artifact.hash;
    }
    return {
      stream: io.stream,
      byteCount: io.byteCount.toString(),
      streamOffset: io.streamOffset.toString(),
      ...(io.journalSequence === undefined
        ? {}
        : { journalSequence: io.journalSequence.toString() }),
      ...(contentAlgo === undefined ? {} : { contentAlgo }),
      ...(contentHash === undefined ? {} : { contentHash }),
      ...(transform === undefined
        ? {}
        : {
            transform: {
              redacted: transform.redacted,
              truncated: transform.truncated,
              coalesced: transform.coalesced,
              ...(transform.originalByteCount === undefined
                ? {}
                : { originalByteCount: transform.originalByteCount.toString() }),
            },
          }),
    };
  }
  if (p.case === "processStarted") {
    // The arguments are dropped before anything is cloned or stored (`withholdProcessArgs`). A
    // daemon that withholds them itself (sealantd 0.20.0-next.155 on) sends their count and lengths
    // instead, zero and empty for none: kept only when there were some, as `withholdProcessArgs`
    // records them. A value built without them (an older producer, a test) has neither.
    const { args, argCount, argLengths, ...started } = p.value;
    const described =
      typeof argCount === "number" && argCount > 0
        ? { argCount, argLengths: Array.isArray(argLengths) ? [...argLengths] : [] }
        : {};
    return withholdProcessArgs({ ...toJsonSafe(started), ...described, args });
  }
  return p.case === undefined ? {} : toJsonSafe(p.value);
};

/** Normalize a live EventEnvelope (ingest path). Splits ioChunk content out for offload. */
export const normalizeEnvelope = (env: EventEnvelope): NormalizedEvent => {
  const payloadCase: PayloadCase = env.payload.case === undefined ? "unknown" : env.payload.case;
  const payload = buildPayload(env);
  const summary = summarize(payloadCase, payload);
  const scrollback = deriveScrollback(env.processId, env.sessionId, payloadCase, payload);

  let content = undefined as NormalizedEvent["content"];
  if (env.payload.case === "ioChunk" && env.payload.value.content !== undefined) {
    const bytes = env.payload.value.content;
    content = {
      algo: "sha256",
      hash: createHash("sha256").update(bytes).digest("hex"),
      byteSize: env.payload.value.byteCount,
      bytes,
    };
  }

  return {
    eventId: env.eventId,
    runtimeId: env.runtimeId,
    executionId: env.executionId,
    sessionId: env.sessionId,
    processId: env.processId,
    requestId: env.requestId,
    schemaVersion: env.schemaVersion,
    sequence: env.sequence,
    observedAt: env.observedAt,
    monotonicTimestamp: env.monotonicTimestamp,
    captureMethod: env.captureMethod,
    confidence: env.confidence,
    payloadCase,
    payload,
    summary,
    content,
    scrollback,
  };
};

/** Reconstruct a NormalizedEvent from a stored log row (rebuild path; no content bytes needed). */
export const eventRowToNormalized = (row: TelemetryEvent): NormalizedEvent => {
  const payloadCase: PayloadCase = payloadCaseGuard(row.payloadCase) ? row.payloadCase : "unknown";
  // A row stored before arguments were withheld rebuilds without them, too.
  const payload = payloadCase === "processStarted" ? withholdProcessArgs(row.payload) : row.payload;
  return {
    eventId: row.eventId,
    runtimeId: row.runtimeId,
    executionId: row.executionId ?? undefined,
    sessionId: row.sessionId ?? undefined,
    processId: row.processId ?? undefined,
    requestId: row.requestId ?? undefined,
    schemaVersion: row.schemaVersion,
    sequence: row.sequence,
    observedAt: row.observedAt,
    monotonicTimestamp: row.monotonicTimestamp,
    captureMethod: row.captureMethod,
    confidence: row.confidence,
    payloadCase,
    payload,
    summary: summarize(payloadCase, payload),
    content: undefined,
    scrollback: deriveScrollback(
      row.processId ?? undefined,
      row.sessionId ?? undefined,
      payloadCase,
      payload,
    ),
  };
};

const payloadCaseGuard = (value: string): value is PayloadCase =>
  value === "runtimeStateChanged" ||
  value === "runtimeHeartbeat" ||
  value === "processStarted" ||
  value === "processExited" ||
  value === "ioChunk" ||
  value === "telemetryDropped" ||
  value === "fileChange" ||
  value === "fileWatchOverflow" ||
  value === "fileSnapshotCompleted" ||
  value === "fileDiffAvailable" ||
  value === "networkRequest" ||
  value === "networkSourceObserved" ||
  value === "unknown";

/** The append-only log row for one normalized event. */
export const eventRow = (event: NormalizedEvent, runId: string): NewTelemetryEvent => ({
  eventId: event.eventId,
  runId,
  runtimeId: event.runtimeId,
  executionId: event.executionId ?? null,
  sessionId: event.sessionId ?? null,
  processId: event.processId ?? null,
  requestId: event.requestId ?? null,
  schemaVersion: event.schemaVersion,
  sequence: event.sequence,
  observedAt: event.observedAt,
  monotonicTimestamp: event.monotonicTimestamp,
  captureMethod: event.captureMethod,
  confidence: event.confidence,
  payloadCase: event.payloadCase,
  payload: event.payload,
});

export const deriveTimelineRow = (
  event: NormalizedEvent,
  runId: string,
): NewTelemetryTimelineRow => ({
  eventId: event.eventId,
  runId,
  sequence: event.sequence,
  kind: event.payloadCase,
  occurredAt: event.monotonicTimestamp,
  summary: event.summary,
  refJson: event.payload,
});

export const deriveScrollbackRow = (
  event: NormalizedEvent,
  runId: string,
): NewTelemetryScrollbackRow | undefined => {
  const s = event.scrollback;
  if (s === undefined) {
    return undefined;
  }
  return {
    eventId: event.eventId,
    runId,
    processId: s.processId ?? null,
    sessionId: s.sessionId ?? null,
    stream: s.stream,
    streamOffset: s.streamOffset,
    byteCount: s.byteCount,
    contentAlgo: s.contentAlgo ?? null,
    contentHash: s.contentHash ?? null,
    redacted: s.redacted,
    truncated: s.truncated,
    coalesced: s.coalesced,
    originalByteCount: s.originalByteCount ?? null,
    sequence: event.sequence,
    journalSequence: s.journalSequence ?? null,
  };
};

/** The loss span a marker event (a drop count, a watch overflow) carries itself; none for others. */
export const markerLossSpan = (env: EventEnvelope): LossSpanInput | undefined => {
  if (env.payload.case === "telemetryDropped") {
    const dropped = env.payload.value;
    return {
      kind: "dropped_event",
      droppedCount: dropped.count,
      priority: dropped.priority,
      reason: dropped.reason,
      detectedVia: "marker",
      atSequence: env.sequence,
    };
  }
  if (env.payload.case === "fileWatchOverflow") {
    return {
      kind: "watch_overflow",
      reason: env.payload.value.root,
      detectedVia: "marker",
      atSequence: env.sequence,
    };
  }
  return undefined;
};

/**
 * Moves the runtime's last seen sequence on to `sequence`, and answers the `sequence_gap` before it
 * when one opened. `marker`: the event carries a loss span of its own, which stands for any gap.
 */
export const advanceSequence = (
  state: GapDetectionState,
  runtimeId: string,
  sequence: bigint,
  marker: boolean,
): LossSpanInput | undefined => {
  const prev = state.lastSequenceByRuntime.get(runtimeId);
  if (prev === undefined || sequence > prev) state.lastSequenceByRuntime.set(runtimeId, sequence);
  if (marker || prev === undefined || sequence <= prev + 1n) return undefined;
  return {
    kind: "sequence_gap",
    fromSequence: prev + 1n,
    toSequence: sequence - 1n,
    droppedCount: sequence - prev - 1n,
    detectedVia: "gap",
  };
};

/** Per-runtime sequence-gap + explicit-drop detection. Mutates+returns the threaded accumulator. */
export const detectGap = (
  state: GapDetectionState,
  env: EventEnvelope,
): { readonly nextState: GapDetectionState; readonly lossSpan: LossSpanInput | undefined } => {
  const marker = markerLossSpan(env);
  const gap = advanceSequence(state, env.runtimeId, env.sequence, marker !== undefined);
  return { nextState: state, lossSpan: marker ?? gap };
};

/** Reassemble ordered byte runs by `streamOffset` (NOT arrival order); reports explicit gaps. */
export const reassembleByStreamOffset = (
  chunks: ReadonlyArray<{ readonly streamOffset: bigint; readonly bytes: Uint8Array }>,
): {
  readonly bytes: Uint8Array;
  readonly gaps: ReadonlyArray<{ readonly from: bigint; readonly to: bigint }>;
} => {
  const sorted = chunks.toSorted((a, b) =>
    a.streamOffset < b.streamOffset ? -1 : a.streamOffset > b.streamOffset ? 1 : 0,
  );
  const parts: Buffer[] = [];
  const gaps: Array<{ from: bigint; to: bigint }> = [];
  let expected = sorted.length > 0 ? sorted[0]!.streamOffset : 0n;
  for (const chunk of sorted) {
    if (chunk.streamOffset > expected) {
      gaps.push({ from: expected, to: chunk.streamOffset });
    }
    parts.push(Buffer.from(chunk.bytes));
    expected = chunk.streamOffset + BigInt(chunk.bytes.length);
  }
  return { bytes: new Uint8Array(Buffer.concat(parts)), gaps };
};
