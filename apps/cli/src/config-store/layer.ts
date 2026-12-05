import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Effect, Layer } from "effect";

import { configFilePath, parseConfigFile } from "../config.js";
import { CliFailure, describeUnknown } from "../errors.js";
import { type CliConfigFile, type CliConfigStore, CliConfigStoreService } from "./service.js";

const errnoCode = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

const makeCliConfigStore = (): CliConfigStore => {
  const filePath = configFilePath(process.env, os.homedir());

  const load = async (): Promise<CliConfigFile> => {
    let contents: string;
    try {
      contents = await fs.readFile(filePath, "utf8");
    } catch (cause) {
      if (errnoCode(cause) === "ENOENT") {
        return {};
      }
      throw cause;
    }
    const parsed = parseConfigFile(contents);
    if (!parsed.ok) {
      throw new CliFailure({
        message: `Could not read ${filePath}: ${parsed.reason}.`,
        hint: "Fix or delete the file, then re-run.",
      });
    }
    return parsed.config;
  };

  const wrap = <A>(run: () => Promise<A>, action: string): Effect.Effect<A, CliFailure> =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        cause instanceof CliFailure
          ? cause
          : new CliFailure({
              message: `Could not ${action} ${filePath}: ${describeUnknown(cause)}.`,
            }),
    });

  return {
    filePath,
    read: wrap(load, "read"),
    write: (patch) =>
      wrap(async () => {
        const current = await load();
        const next = { ...current, ...patch };
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
        return next;
      }, "write"),
  };
};

export const layer: Layer.Layer<CliConfigStoreService> = Layer.sync(
  CliConfigStoreService,
  makeCliConfigStore,
);

