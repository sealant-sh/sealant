/**
 * The SSH gateway process: its layer launched for as long as the process runs. SIGINT and SIGTERM
 * interrupt it, which stops the SSH server (open connections finish first) and then flushes the
 * error capture (`gateway-layer.ts`). Refused settings or host key material exit 78.
 */
import { NodeRuntime } from "@effect/platform-node";
import { observedMain } from "@sealant/observability";
import { Layer } from "effect";

import { SshGatewayLayer } from "./gateway-layer.js";

// A startup failure is logged by the runtime, outside the gateway's layer: observed before it
// leaves, so that log line holds plain, redacted data too.
Layer.launch(SshGatewayLayer).pipe(observedMain, NodeRuntime.runMain);
