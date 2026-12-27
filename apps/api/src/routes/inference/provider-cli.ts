/**
 * One run of a provider's official CLI for an inference exchange: spawned with nothing of the API's
 * own environment, killed at its deadline or as soon as its caller goes away.
 */
import { spawn } from "node:child_process";

import { Effect } from "effect";

import { InferenceEngineError } from "./claude-engine/service.js";
import { soundsLikeAuthFailure } from "./support.js";

/** Bounded stderr capture: enough to diagnose, never a transcript. */
const STDERR_TAIL_LIMIT = 4_000;

export interface ProviderCliRun {
  /** The provider as an error names it: "Codex", "Antigravity". */
  readonly provider: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** Written to the CLI's stdin, which is then closed. Without it the CLI gets no stdin. */
  readonly stdin?: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  /** Each non-empty stdout line, trimmed. */
  readonly onLine: (line: string) => void;
}

export interface ProviderCliExit {
  readonly code: number | null;
  readonly stderrTail: string;
}

/** Resolves when the CLI exits, whatever its code; rejects when it is not let finish or start. */
export const runProviderCli = (run: ProviderCliRun): Promise<ProviderCliExit> => {
  const { provider, signal, timeoutMs } = run;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let stderrTail = "";
    let stdoutBuffer = "";
    let settled = false;

    const child = spawn(run.executable, run.args, {
      env: run.env,
      cwd: run.cwd,
      stdio: [run.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });

    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      finish();
    };

    // The caller was interrupted (its request went away): the CLI stops now rather than running
    // on, unobserved, until the deadline.
    const abort = (): void => {
      child.kill("SIGKILL");
      settle(() => reject(signal.reason));
    };
    signal.addEventListener("abort", abort, { once: true });

    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      settle(() =>
        reject(
          new InferenceEngineError({
            reason: "timeout",
            message: `${provider} inference timed out after ${timeoutMs / 1_000}s.`,
          }),
        ),
      );
    }, timeoutMs);
    timeout.unref?.();

    const takeLine = (raw: string): void => {
      const line = raw.trim();
      if (line.length > 0) run.onLine(line);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      const lines = (stdoutBuffer + chunk).split("\n");
      stdoutBuffer = lines.pop() ?? "";
      lines.forEach(takeLine);
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });

    // A CLI that refuses to start closes stdin before reading it. Its exit says why.
    child.stdin?.on("error", () => {});
    child.stdin?.end(run.stdin);

    child.on("error", (error) => {
      settle(() =>
        reject(
          new InferenceEngineError({
            reason: "engine",
            message: `Failed to spawn the ${provider} CLI: ${error.message}`,
            cause: error,
          }),
        ),
      );
    });

    child.on("close", (code) => {
      settle(() => {
        takeLine(stdoutBuffer);
        resolve({ code, stderrTail: stderrTail.trim() });
      });
    });
  });
};

/** `error` as the engine's failure, its text redacted. */
export const toEngineError = (
  error: unknown,
  redact: (text: string) => string,
): InferenceEngineError => {
  if (error instanceof InferenceEngineError) return error;
  const message = redact(error instanceof Error ? error.message : String(error));
  return new InferenceEngineError({
    reason: soundsLikeAuthFailure(message) ? "auth-words" : "engine",
    message,
    cause: error,
  });
};

/** The exchange's session-end hook, run once its exchange ends, however it ends; a failure is only logged. */
export const sessionEnd = (
  provider: string,
  onSessionEnd: (() => Promise<void>) | undefined,
): Effect.Effect<void> =>
  onSessionEnd === undefined
    ? Effect.void
    : Effect.tryPromise(onSessionEnd).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`${provider} inference onSessionEnd hook failed`, error),
        ),
      );
