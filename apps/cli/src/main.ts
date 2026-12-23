import { NodeRuntime } from "@effect/platform-node";
import { Console, Effect } from "effect";
import { CliError, Command } from "effect/cli";

import packageJson from "../package.json" with { type: "json" };
import { configCommand } from "./commands/config.js";
import { profilesCommand } from "./commands/profiles.js";
import { authRemoveCommand } from "./commands/remove.js";
import { authStatusCommand } from "./commands/status.js";
import { ApiUrlFlag, OwnerFlag } from "./config.js";
import { CliFailure, describeUnknown } from "./errors.js";
import { MainLayer } from "./main-layer.js";
import { authAntigravityCommand } from "./providers/antigravity.js";
import { authClaudeCommand } from "./providers/claude.js";
import { authCodexCommand } from "./providers/codex.js";
import { authGithubCommand } from "./providers/github.js";
import { authOpencodeCommand } from "./providers/opencode.js";
import { authPiCommand } from "./providers/pi.js";
import { isTerminal, makePalette } from "./render.js";

const authCommand = Command.make("auth").pipe(
  Command.withDescription("Connect and manage AI-subscription and GitHub credentials"),
  Command.withSubcommands([
    authClaudeCommand,
    authCodexCommand,
    authGithubCommand,
    authPiCommand,
    authOpencodeCommand,
    authAntigravityCommand,
    authStatusCommand,
    authRemoveCommand,
  ]),
);

const rootCommand = Command.make("sealant").pipe(
  Command.withDescription(
    "Sealant CLI — connect AI-subscription credentials to your self-hosted control plane",
  ),
  Command.withSubcommands([authCommand, profilesCommand, configCommand]),
  Command.withGlobalFlags([ApiUrlFlag, OwnerFlag]),
);

/**
 * Expected failures render as clean one-liners with exit code 1 — never stack traces. Anything
 * uncaught here is a bug and is reported by the runtime as a defect.
 */
const handleFailure = (error: unknown): Effect.Effect<void> =>
  Effect.gen(function* () {
    const palette = makePalette(isTerminal(process.stderr) && process.env.NO_COLOR === undefined);
    if (error instanceof CliFailure) {
      yield* Console.error(palette.red(`error: ${error.message}`));
      if (error.hint !== undefined) {
        yield* Console.error(palette.dim(error.hint));
      }
      process.exitCode = 1;
      return;
    }
    if (CliError.isCliError(error)) {
      if (error instanceof CliError.ShowHelp) {
        // Help text was already rendered by the framework.
        process.exitCode = error.errors.length > 0 ? 1 : 0;
        return;
      }
      yield* Console.error(palette.red(`error: ${error.message}`));
      process.exitCode = 1;
      return;
    }
    yield* Console.error(palette.red(`unexpected error: ${describeUnknown(error)}`));
    process.exitCode = 1;
  });

Command.run(rootCommand, { version: packageJson.version }).pipe(
  Effect.catch(handleFailure),
  Effect.provide(MainLayer),
  NodeRuntime.runMain(),
);
