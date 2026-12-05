/**
 * The API's settings (`AppEnv`): read once through Effect `Config` when the server's layer is
 * built (`./layer.ts`), and yielded by every service and handler that needs one. Nothing in the API
 * reads `process.env` for them.
 */
import type { AppEnv } from "@sealant/validators/env";
import { Context, Runtime, Schema } from "effect";

export class ApiEnv extends Context.Service<ApiEnv, AppEnv>()("@sealant/api/config/ApiEnv") {}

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
