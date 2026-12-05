import { Effect } from "effect";

import * as SealantRuntimeLayer from "../sealantd/runtime/layer.js";
import type { SealantTarget } from "../sealantd/runtime/service.js";
import {
  type ControlChannel,
  controlHealth,
  writeControlCredentialFiles,
} from "./kubernetes/adapter.js";
import type { CredentialFileInjection } from "./runtime-adapter.js";
import { adapterTry, runtimeAdapterError } from "./runtime-call.js";

/**
 * The live control channel on its own control runtime, as the worker's graph gives an adapter:
 * for a test that reaches a real or fake daemon over it.
 */
export const testControlChannel: ControlChannel = {
  health: (target) =>
    controlHealth(target).pipe(
      Effect.provide(SealantRuntimeLayer.layer),
      Effect.mapError(runtimeAdapterError),
    ),
  writeCredentialFiles: (target, files) =>
    writeControlCredentialFiles(target, files).pipe(
      Effect.provide(SealantRuntimeLayer.layer),
      Effect.mapError(runtimeAdapterError),
    ),
};

/** A control channel written as Promises (a test's mocks). */
export interface PromiseControlChannel {
  readonly health: (target: SealantTarget) => Promise<void>;
  readonly writeCredentialFiles: (
    target: SealantTarget,
    files: readonly CredentialFileInjection[],
  ) => Promise<void>;
}

/** A test's Promise-shaped channel as the one an adapter is built with. */
export const effectControlChannel = (channel: PromiseControlChannel): ControlChannel => ({
  health: (target) => adapterTry(() => channel.health(target)),
  writeCredentialFiles: (target, files) =>
    adapterTry(() => channel.writeCredentialFiles(target, files)),
});
