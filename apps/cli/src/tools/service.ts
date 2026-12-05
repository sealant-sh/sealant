import * as path from "node:path";

import { Context, Effect } from "effect";

import { CliFailure } from "../errors.js";

/*
 * External tool runner: locating and spawning the official provider CLIs (`claude`, `codex`,
 * `gh`). Interactive spawns inherit stdio so the provider's own auth flow runs untouched — the
 * Sealant CLI never participates in any provider OAuth loop.
 */

/** All PATH entries joined with the command name — pure, for unit tests. */
export const candidateExecutablePaths = (
  command: string,
  pathVariable: string | undefined,
  delimiter: string = path.delimiter,
): ReadonlyArray<string> =>
  (pathVariable ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((directory) => path.join(directory, command));

export interface ExternalTools {
  /** Absolute path of the executable on PATH, or null when absent. */
  readonly which: (command: string) => Effect.Effect<string | null>;
  /** Spawn with inherited stdio (interactive provider flows). Resolves with the exit code. */
  readonly runInteractive: (
    command: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<number, CliFailure>;
  /** Run non-interactively and capture trimmed stdout; non-zero exit becomes a CliFailure. */
  readonly capture: (
    command: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<string, CliFailure>;
}

export class ExternalToolsService extends Context.Service<ExternalToolsService, ExternalTools>()(
  "@sealant/cli/tools/ExternalToolsService",
) {}
