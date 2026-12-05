/**
 * The API's settings (`AppEnv`): read once through Effect `Config` when the server's layer is
 * built (`./layer.ts`), and yielded by every service and handler that needs one. Nothing in the API
 * reads `process.env` for them.
 */
import type { AppEnv } from "@sealant/validators/env";
import { Context } from "effect";

export class ApiEnv extends Context.Service<ApiEnv, AppEnv>()("@sealant/api/config/ApiEnv") {}
