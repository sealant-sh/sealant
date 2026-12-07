/**
 * The API's settings (`AppEnv`): read once through Effect `Config` when the server's layer is
 * built (`./layer.ts`), and yielded by every service and handler that needs one. Nothing in the API
 * reads `process.env` for them.
 */
import type { AppEnv } from "@sealant/validators/env";
import { Context, type Redacted, Runtime, Schema } from "effect";

/** The settings that are secrets: held as `Redacted`, so a log or an error never prints one. */
export type ApiSecretSetting =
  | "DATABASE_URL"
  | "SEALANT_CREDENTIALS_KEY"
  | "SEALANT_INTERNAL_NODE_BRIDGE_TOKEN"
  | "SEALANT_SERVICE_KEYS"
  | "WORKSPACE_SSH_GATEWAY_TOKEN";

/** {@link AppEnv} with each {@link ApiSecretSetting} redacted; read one with `Redacted.value`. */
export type ApiSettings = Omit<AppEnv, ApiSecretSetting> & {
  readonly DATABASE_URL: Redacted.Redacted;
  readonly SEALANT_CREDENTIALS_KEY?: Redacted.Redacted;
  readonly SEALANT_INTERNAL_NODE_BRIDGE_TOKEN?: Redacted.Redacted;
  readonly SEALANT_SERVICE_KEYS?: Redacted.Redacted;
  readonly WORKSPACE_SSH_GATEWAY_TOKEN?: Redacted.Redacted;
};

export class ApiEnv extends Context.Service<ApiEnv, ApiSettings>()("@sealant/api/config/ApiEnv") {}

/** EX_CONFIG from sysexits(3): the process was started with configuration it refuses. */
const EX_CONFIG = 78;

/**
 * A setting the API's schema refuses, or a file a setting names that could not be read. Its
 * message names the setting; `runMain` exits with code 78.
 */
export class ApiConfigError extends Schema.TaggedError<ApiConfigError>()("ApiConfigError", {
  message: Schema.String,
}) {
  readonly [Runtime.errorExitCode] = EX_CONFIG;
}
