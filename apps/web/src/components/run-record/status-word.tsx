/**
 * Status as a dot + word (DESIGN.md §4) — never a filled pill, never a tinted row. Green only
 * for an observed result, red only for demonstrated breakage, amber for not-yet-run, a hollow
 * ring for a disposition not yet made.
 */

export type StatusTone = "observed" | "pending" | "breakage" | "open";

const TONE_CLASSES: Record<StatusTone, { dot: string; text: string }> = {
  observed: { dot: "bg-success-dot", text: "text-success" },
  pending: { dot: "bg-warning-dot", text: "text-warning" },
  breakage: { dot: "bg-danger-dot", text: "text-danger" },
  open: { dot: "border-[1.5px] border-input bg-transparent", text: "text-ink-2" },
};

export function StatusWord({ tone, word }: { readonly tone: StatusTone; readonly word: string }) {
  const classes = TONE_CLASSES[tone];
  return (
    <span className="inline-flex items-center gap-2 text-xs font-medium">
      <span className={`size-1.5 shrink-0 rounded-full ${classes.dot}`} aria-hidden="true" />
      <span className={classes.text}>{word}</span>
    </span>
  );
}

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

/** How a run ended, as the run record reads it back. */
export interface RunOutcome {
  readonly status: RunStatus;
  readonly exitCode?: number | undefined;
  /** The POSIX number of the signal that ended its program; it then has no exit code. */
  readonly exitSignal?: number | undefined;
}

/** Linux names of the signals that commonly end a run's program, by POSIX number. */
const SIGNAL_NAMES: Readonly<Record<number, string>> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  6: "SIGABRT",
  9: "SIGKILL",
  11: "SIGSEGV",
  13: "SIGPIPE",
  15: "SIGTERM",
};

/** A signal as a person reads it: `SIGHUP`, or `signal 34` for one without a common name. */
const signalName = (signal: number): string => SIGNAL_NAMES[signal] ?? `signal ${String(signal)}`;

/**
 * The run's status word. A completed run says how its program ended only as far as it was
 * recorded: its exit code, the signal that ended it, or that nothing recorded it; never `exit 0`
 * for a run that had none.
 */
export const runStatusPresentation = (run: RunOutcome): { tone: StatusTone; word: string } => {
  switch (run.status) {
    case "completed":
      if (run.exitCode !== undefined) return { tone: "observed", word: "Completed · observed" };
      if (run.exitSignal !== undefined) {
        return { tone: "observed", word: `Ended · ${signalName(run.exitSignal)}` };
      }
      return { tone: "open", word: "Ended · exit not recorded" };
    case "failed":
      return {
        tone: "breakage",
        word: run.exitCode === undefined ? "Failed · observed" : `Failed · exit ${run.exitCode}`,
      };
    case "running":
      return { tone: "observed", word: "Recording" };
    case "queued":
      return { tone: "pending", word: "Queued" };
    case "cancelled":
      return { tone: "open", word: "Cancelled" };
  }
};

/** The run's exit for its metadata line: `exit 0`, `signal 1 (SIGHUP)`, or none recorded. */
export const runExitLabel = (run: RunOutcome): string | undefined => {
  if (run.exitCode !== undefined) return `exit ${String(run.exitCode)}`;
  if (run.exitSignal === undefined) return undefined;
  const name = SIGNAL_NAMES[run.exitSignal];
  return `signal ${String(run.exitSignal)}${name === undefined ? "" : ` (${name})`}`;
};

export function RecordingPulse() {
  return (
    <span
      className="relative inline-flex size-2.5 shrink-0 items-center justify-center"
      aria-hidden="true"
    >
      <span className="absolute inline-flex size-2.5 rounded-full bg-primary/40 motion-safe:animate-ping" />
      <span className="relative size-2 rounded-full bg-primary" />
    </span>
  );
}
