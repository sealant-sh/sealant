/**
 * What one command printed, kept as its events pass through the exec recorder, for an exec run
 * that answers in its request. The record is still the run's telemetry; this is a bounded copy of
 * one process's stdout and stderr, so a caller of a short command reads them in the answer.
 */
import { StreamKind } from "@sealant/runtime-client";
import type { EventEnvelope } from "@sealant/runtime-protocol";

/** One command's exit and output, as an exec run in its request answers with them. */
export interface CommandOutput {
  /** Its exit code; null when its exit was not seen (the run says why). */
  readonly exitCode: number | null;
  /** The first bytes of its stdout, decoded as UTF-8. */
  readonly stdout: string;
  /** The first bytes of its stderr, decoded as UTF-8. */
  readonly stderr: string;
  /**
   * Some of its output is not here: past the limit, cut by the daemon, or held by the daemon as
   * an artifact. The run's record has what the daemon sent.
   */
  readonly truncated: boolean;
}

/** Takes one process's events as they are recorded; `settle` reads what they said. */
export interface CommandOutputBuffer {
  readonly take: (event: EventEnvelope) => void;
  readonly settle: () => CommandOutput;
}

/** A buffer for the process `processId`, keeping the first `limitBytes` of each stream. */
export const commandOutputBuffer = (processId: string, limitBytes: number): CommandOutputBuffer => {
  const streams = { stdout: new StreamHead(limitBytes), stderr: new StreamHead(limitBytes) };
  let truncated = false;
  let exitCode: number | null = null;
  return {
    take: (event) => {
      if (event.processId !== processId) return;
      const payload = event.payload;
      if (payload.case === "processExited") {
        exitCode = payload.value.exitCode ?? null;
        return;
      }
      if (payload.case !== "ioChunk") return;
      const chunk = payload.value;
      const stream =
        chunk.stream === StreamKind.STDOUT
          ? streams.stdout
          : chunk.stream === StreamKind.STDERR
            ? streams.stderr
            : undefined;
      if (stream === undefined) return;
      if (chunk.content === undefined || chunk.transform?.truncated === true) truncated = true;
      if (chunk.content !== undefined && !stream.push(chunk.content)) truncated = true;
    },
    settle: () => ({
      exitCode,
      stdout: streams.stdout.text(),
      stderr: streams.stderr.text(),
      truncated,
    }),
  };
};

/** The first `limitBytes` of one stream. */
class StreamHead {
  readonly #chunks: Uint8Array[] = [];
  #bytes = 0;

  constructor(readonly limitBytes: number) {}

  /** Keeps what fits; false when some of `content` did not. */
  push(content: Uint8Array): boolean {
    const room = this.limitBytes - this.#bytes;
    const kept = content.byteLength <= room ? content : content.subarray(0, Math.max(0, room));
    if (kept.byteLength > 0) {
      this.#chunks.push(kept);
      this.#bytes += kept.byteLength;
    }
    return kept.byteLength === content.byteLength;
  }

  text(): string {
    return Buffer.concat(this.#chunks).toString("utf8");
  }
}
