import { readFile } from "node:fs/promises";

import { agentAuthJsonForUpload } from "@sealant/api-contracts";
import { Console, Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";

import { ControlPlaneClientService, toApiSettings } from "../api-client/service.js";
import { currentSettings } from "../config.js";
import { CliFailure } from "../errors.js";
import { abortedByUser, confirmStep } from "../prompts.js";
import { isColorEnabled, makePalette } from "../render.js";

export function agentAuthCommand<const P extends "pi" | "opencode">(
  provider: P,
  path: () => string,
  hint: string,
) {
  const label = provider === "pi" ? "pi" : "OpenCode";
  return Command.make(
    provider,
    {
      name: Flag.String("name").pipe(
        Flag.optional,
        Flag.withDescription("Name of the account to connect or replace"),
      ),
      file: Flag.String("file").pipe(
        Flag.optional,
        Flag.withDescription(`Path to ${label}'s auth.json`),
      ),
      yes: Flag.Boolean("yes").pipe(Flag.withAlias("y"), Flag.withDescription("Skip confirmation")),
    },
    ({ file, name, yes }) =>
      Effect.gen(function* () {
        const settings = yield* currentSettings;
        const client = yield* ControlPlaneClientService;
        const palette = makePalette(isColorEnabled());
        const location = Option.getOrUndefined(file) ?? path();
        yield* Console.log(
          `Sealant refreshes your ${label} ChatGPT login. Workspaces receive a copy without the refresh token.`,
        );
        const consent = yield* confirmStep({
          message: `Read ${location} and upload only the ChatGPT login to ${settings.apiUrl.value}?`,
          yes,
        });
        if (!consent) return yield* abortedByUser();
        const raw = yield* Effect.tryPromise({
          try: () => readFile(location, "utf8"),
          catch: () => new CliFailure({ message: `Could not read ${location}.`, hint }),
        });
        const secret = agentAuthJsonForUpload(provider, raw);
        if (!secret)
          return yield* new CliFailure({
            message: `No ${label} ChatGPT login in ${location}.`,
            hint,
          });
        const account = yield* client.createConnectedAccount(toApiSettings(settings), {
          provider,
          name: Option.getOrUndefined(name),
          secret,
        });
        yield* Console.log(
          `${palette.green("✓")} Connected ${palette.bold(`${provider}/${account.name}`)} (${account.status})`,
        );
        yield* Console.log(
          palette.dim(
            `Bind it to a profile: sealant profiles bind <profile> --${provider} ${account.name}`,
          ),
        );
      }),
  ).pipe(Command.withDescription(`Connect ${label}'s ChatGPT login`));
}
