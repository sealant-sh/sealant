import { Effect } from "effect";

import * as SealantRuntimeLayer from "../sealantd/runtime/layer.js";
import { liveControlChannel } from "./kubernetes/adapter.js";

/**
 * The live control channel on its own control runtime, as the worker's graph gives an adapter:
 * for a test that reaches a real or fake daemon over it.
 */
export const testControlChannel = liveControlChannel((effect, options) =>
  Effect.runPromise(Effect.provide(effect, SealantRuntimeLayer.layer), options),
);
