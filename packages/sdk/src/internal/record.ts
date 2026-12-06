/**
 * A run's record as the SDK reads it: the timeline's page size, the loss report, and the terminal
 * commands folded from the timeline with their transcript. Shared by the Promise facade's
 * `run.record` and the Effect API's record reads.
 */
import type { RunLossReport, TimelineEntry as WireTimelineEntry } from "@sealant/api-contracts";

import type { LossReport, RunCommand } from "../types.js";

/**
 * Entries asked for per timeline read: the server's largest page. A read that answers a full page
 * is followed by the next, from the sequence after its last entry, until one answers short, so a
 * record longer than any one page is read whole.
 */
export const TIMELINE_PAGE_SIZE = 5000;

/** Wire → public loss report. */
export const toLossReport = (wire: RunLossReport): LossReport => ({
  complete: !wire.earlyClose && wire.droppedEventCount === "0" && wire.sequenceGapCount === 0,
  // Pass boundaries through only when present — do not fabricate a {0, 0} span.
  spans: wire.spans.map((span) => ({
    ...(span.fromSequence === undefined ? {} : { fromSequence: BigInt(span.fromSequence) }),
    ...(span.toSequence === undefined ? {} : { toSequence: BigInt(span.toSequence) }),
  })),
});

// ---------------------------------------------------------------------------------------------
// Transcript reconstruction — turn the raw timeline into the terminal commands a human cares about.
// ---------------------------------------------------------------------------------------------

const STDERR_STREAM = 3; // StreamKind.STDERR (stdout is 2)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const SHELL_SAFE = /^[A-Za-z0-9_/.:=@%+-]+$/;
const quoteArg = (arg: string): string =>
  arg.length > 0 && SHELL_SAFE.test(arg) ? arg : `"${arg.replace(/(["\\$`])/g, "\\$1")}"`;
/**
 * The platform never stores a process's arguments (they can carry secrets), only how many there
 * were, so a recorded command reads `sh (2 arguments not recorded)`. A record from an older
 * platform still carries them, and reads as the full line.
 */
const formatCommandLine = (
  executable: string,
  args: readonly string[],
  argCount: number,
): string => {
  if (args.length === 0 && argCount > 0) {
    return `${executable} (${argCount} ${argCount === 1 ? "argument" : "arguments"} not recorded)`;
  }
  return [executable, ...args.map(quoteArg)].join(" ");
};

const humanBytes = (n: number): string => {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
};
const humanDuration = (ms: number): string =>
  ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;

/**
 * Folds the timeline into the ordered list of terminal commands. Process boundaries are
 * `processStarted`/`processExited`; `ioChunk` byte counts accrue to the current command. Daemon noise
 * (`runtimeStateChanged`, and the boot foreground we never `processStarted`) is skipped naturally.
 */
export const reconstructCommands = (entries: readonly WireTimelineEntry[]): RunCommand[] => {
  const commands: RunCommand[] = [];
  let current:
    | {
        executable: string;
        args: string[];
        argCount: number;
        cwd?: string;
        stdoutBytes: number;
        stderrBytes: number;
      }
    | undefined;

  const flush = (exit?: { exitCode?: number; signal?: number; durationMs?: number }): void => {
    if (current === undefined) {
      return;
    }
    commands.push({
      executable: current.executable,
      args: current.args,
      argCount: current.argCount,
      command: formatCommandLine(current.executable, current.args, current.argCount),
      ...(current.cwd === undefined ? {} : { cwd: current.cwd }),
      ...(exit?.exitCode === undefined ? {} : { exitCode: exit.exitCode }),
      ...(exit?.signal === undefined ? {} : { signal: exit.signal }),
      ...(exit?.durationMs === undefined ? {} : { durationMs: exit.durationMs }),
      stdoutBytes: current.stdoutBytes,
      stderrBytes: current.stderrBytes,
    });
    current = undefined;
  };

  for (const entry of entries) {
    const ref = isRecord(entry.ref) ? entry.ref : {};
    if (entry.kind === "processStarted") {
      flush();
      const rawArgs: unknown = ref["args"];
      const args = Array.isArray(rawArgs) ? rawArgs.map((a) => String(a)) : [];
      const argCount = ref["argCount"];
      current = {
        executable: typeof ref["executable"] === "string" ? ref["executable"] : "?",
        args,
        argCount: typeof argCount === "number" ? argCount : args.length,
        ...(typeof ref["cwd"] === "string" ? { cwd: ref["cwd"] } : {}),
        stdoutBytes: 0,
        stderrBytes: 0,
      };
    } else if (entry.kind === "ioChunk" && current !== undefined) {
      const bytes = typeof ref["byteCount"] === "string" ? Number(ref["byteCount"]) : 0;
      if (ref["stream"] === STDERR_STREAM) {
        current.stderrBytes += bytes;
      } else {
        current.stdoutBytes += bytes;
      }
    } else if (entry.kind === "processExited") {
      flush({
        ...(typeof ref["exitCode"] === "number" ? { exitCode: ref["exitCode"] } : {}),
        ...(typeof ref["signal"] === "number" ? { signal: ref["signal"] } : {}),
        ...(typeof ref["durationMicros"] === "string"
          ? { durationMs: Math.round(Number(ref["durationMicros"]) / 1000) }
          : {}),
      });
    }
  }
  flush();
  return commands;
};

export const renderTranscript = (commands: readonly RunCommand[]): string => {
  if (commands.length === 0) {
    return "(no commands recorded)\n";
  }
  const blocks = commands.map((command) => {
    const io: string[] = [];
    if (command.stdoutBytes > 0) {
      io.push(`stdout ${humanBytes(command.stdoutBytes)}`);
    }
    if (command.stderrBytes > 0) {
      io.push(`stderr ${humanBytes(command.stderrBytes)}`);
    }
    const outcome =
      command.signal !== undefined
        ? `terminated (signal ${command.signal})`
        : command.exitCode === 0
          ? "completed (exit 0)"
          : command.exitCode !== undefined
            ? `failed (exit ${command.exitCode})`
            : "ended";
    const duration =
      command.durationMs === undefined ? "" : ` · ${humanDuration(command.durationMs)}`;
    return `  $ ${command.command}\n      ↳ ${[...io, outcome].join(" · ")}${duration}`;
  });
  return `${blocks.join("\n\n")}\n`;
};
