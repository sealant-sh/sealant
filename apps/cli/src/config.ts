import * as path from "node:path";

import { Effect, Option } from "effect";
import { Flag, GlobalFlag } from "effect/cli";

import { type CliConfigFile, CliConfigStoreService } from "./config-store/service.js";

/* ------------------------------------------------------------------------------------------------
 * Pure config resolution (unit-tested in config.test.ts)
 * ---------------------------------------------------------------------------------------------- */

export type { CliConfigFile };

export type SettingSource = "flag" | "env" | "config" | "default";

export interface ResolvedSetting {
  readonly value: string;
  readonly source: SettingSource;
}

export interface ResolvedSettings {
  readonly apiUrl: ResolvedSetting;
  readonly ownerUserId: ResolvedSetting;
}

export const DEFAULT_API_URL = "http://localhost:4000";
export const DEFAULT_OWNER_USER_ID = "usr_local";
export const API_URL_ENV_VAR = "SEALANT_API_URL";
export const OWNER_USER_ID_ENV_VAR = "SEALANT_OWNER_USER_ID";

export const CONFIG_KEYS = ["apiUrl", "ownerUserId"] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

/** `~/.config/sealant/config.json`, honoring `XDG_CONFIG_HOME`. */
export const configFilePath = (
  env: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
): string => {
  const configHome = env.XDG_CONFIG_HOME?.trim();
  const base =
    configHome !== undefined && configHome !== ""
      ? configHome
      : path.join(homeDirectory, ".config");
  return path.join(base, "sealant", "config.json");
};

export type ParsedConfigFile =
  | { readonly ok: true; readonly config: CliConfigFile }
  | { readonly ok: false; readonly reason: string };

/** Lenient parse: unknown keys are ignored, non-string values are dropped. */
export const parseConfigFile = (contents: string): ParsedConfigFile => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return { ok: false, reason: "not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "expected a JSON object" };
  }
  const record: Record<string, unknown> = { ...parsed };
  const config: { apiUrl?: string; ownerUserId?: string } = {};
  if (typeof record.apiUrl === "string" && record.apiUrl.trim() !== "") {
    config.apiUrl = record.apiUrl.trim();
  }
  if (typeof record.ownerUserId === "string" && record.ownerUserId.trim() !== "") {
    config.ownerUserId = record.ownerUserId.trim();
  }
  return { ok: true, config };
};

const pickSetting = (
  candidates: ReadonlyArray<{ readonly source: SettingSource; readonly value: string | undefined }>,
  fallback: string,
): ResolvedSetting => {
  for (const candidate of candidates) {
    if (typeof candidate.value === "string" && candidate.value.trim() !== "") {
      return { value: candidate.value.trim(), source: candidate.source };
    }
  }
  return { value: fallback, source: "default" };
};

/** Precedence: flag > env > config file > built-in default. */
export const resolveSettings = (input: {
  readonly flags: { readonly apiUrl: string | undefined; readonly ownerUserId: string | undefined };
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly file: CliConfigFile;
}): ResolvedSettings => ({
  apiUrl: pickSetting(
    [
      { source: "flag", value: input.flags.apiUrl },
      { source: "env", value: input.env[API_URL_ENV_VAR] },
      { source: "config", value: input.file.apiUrl },
    ],
    DEFAULT_API_URL,
  ),
  ownerUserId: pickSetting(
    [
      { source: "flag", value: input.flags.ownerUserId },
      { source: "env", value: input.env[OWNER_USER_ID_ENV_VAR] },
      { source: "config", value: input.file.ownerUserId },
    ],
    DEFAULT_OWNER_USER_ID,
  ),
});

/* ------------------------------------------------------------------------------------------------
 * Global flags (--api-url / --owner) + per-invocation settings resolution
 * ---------------------------------------------------------------------------------------------- */

export const ApiUrlFlag = GlobalFlag.Setting("api-url")({
  flag: Flag.String("api-url").pipe(
    Flag.optional,
    Flag.withDescription(
      `Control-plane API URL (env ${API_URL_ENV_VAR}; default ${DEFAULT_API_URL})`,
    ),
  ),
});

export const OwnerFlag = GlobalFlag.Setting("owner")({
  flag: Flag.String("owner").pipe(
    Flag.optional,
    Flag.withDescription(
      `Owner user id (env ${OWNER_USER_ID_ENV_VAR}; default ${DEFAULT_OWNER_USER_ID})`,
    ),
  ),
});

/** Effective settings for the current invocation: global flags > env > config file > defaults. */
export const currentSettings = Effect.gen(function* () {
  const store = yield* CliConfigStoreService;
  const apiUrlFlag = yield* ApiUrlFlag;
  const ownerFlag = yield* OwnerFlag;
  const file = yield* store.read;
  return resolveSettings({
    flags: {
      apiUrl: Option.getOrUndefined(apiUrlFlag),
      ownerUserId: Option.getOrUndefined(ownerFlag),
    },
    env: process.env,
    file,
  });
});
