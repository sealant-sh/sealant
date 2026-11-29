/**
 * The API process: the server layer launched for as long as the process runs. Importing
 * `server.ts` builds nothing; refused configuration fails the build with `ApiStartupError` (exit
 * code 78) and a missing setting with a `ConfigError`.
 */
import { NodeRuntime } from "@effect/platform-node";
import { observedMain } from "@sealant/observability";
import { Layer } from "effect";

import { ServerLayer } from "./server.js";

// A startup failure is logged by the runtime, outside the server layer's observers: observed
// before it leaves, so that log line holds plain, redacted data too.
Layer.launch(ServerLayer).pipe(observedMain, NodeRuntime.runMain);
