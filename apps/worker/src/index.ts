/**
 * The worker process: its root layer launched for as long as the process runs. SIGINT and SIGTERM
 * interrupt it, which releases every layer in dependency order (`worker-layer.ts`); a layer that
 * fails to build exits non-zero (78 for refused configuration) instead of retrying forever.
 */
import { NodeRuntime } from "@effect/platform-node";
import { observedMain } from "@sealant/observability";
import { Layer } from "effect";

import { WorkerMainLayer } from "./worker-layer.js";

// A startup failure is logged by the runtime, outside the root's observers: observed before it
// leaves, so that log line holds plain, redacted data too.
Layer.launch(WorkerMainLayer).pipe(observedMain, NodeRuntime.runMain);
