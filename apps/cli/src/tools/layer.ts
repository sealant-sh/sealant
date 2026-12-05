import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";

import { Effect, Layer } from "effect";

import { CliFailure, describeUnknown } from "../errors.js";
import { candidateExecutablePaths, type ExternalTools, ExternalToolsService } from "./service.js";

const makeExternalTools = (): ExternalTools => ({
  which: (command) =>
    Effect.sync(() => {
      for (const candidate of candidateExecutablePaths(command, process.env.PATH)) {
        try {
          accessSync(candidate, constants.X_OK);
          return candidate;
        } catch {
          // keep looking
        }
      }
      return null;
    }),
  runInteractive: (command, args) =>
    Effect.tryPromise({
      try: () =>
        new Promise<number>((resolvePromise, rejectPromise) => {
          const child = spawn(command, [...args], { stdio: "inherit" });
          child.once("error", rejectPromise);
          child.once("exit", (code) => resolvePromise(code ?? 0));
        }),
      catch: (cause) =>
        new CliFailure({
          message: `Failed to run \`${command} ${args.join(" ")}\`: ${describeUnknown(cause)}.`,
        }),
    }),
  capture: (command, args) =>
    Effect.tryPromise({
      try: () =>
        new Promise<string>((resolvePromise, rejectPromise) => {
          execFile(command, [...args], { encoding: "utf8" }, (error, stdout, stderr) => {
            if (error !== null) {
              const detail = stderr.trim() !== "" ? stderr.trim() : error.message;
              rejectPromise(new Error(detail));
              return;
            }
            resolvePromise(stdout.trim());
          });
        }),
      catch: (cause) =>
        new CliFailure({
          message: `\`${command} ${args.join(" ")}\` failed: ${describeUnknown(cause)}.`,
        }),
    }),
});

export const layer: Layer.Layer<ExternalToolsService> = Layer.sync(
  ExternalToolsService,
  makeExternalTools,
);
