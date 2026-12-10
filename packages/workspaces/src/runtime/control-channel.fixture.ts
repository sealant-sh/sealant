import { Effect } from "effect";

import * as SealantRuntimeLayer from "../sealantd/runtime/layer.js";
import { SealantRuntime, type SealantTarget } from "../sealantd/runtime/service.js";
import {
  type ControlChannel,
  controlHealth,
  liveControlChannel,
  writeControlCredentialFiles,
} from "./kubernetes/adapter.js";
import type { CredentialFileInjection } from "./runtime-adapter.js";
import {
  adapterFail,
  adapterTry,
  runtimeAdapterError,
  type RuntimeAdapterError,
} from "./runtime-call.js";

/**
 * The live control channel on its own control runtime, as the worker's graph gives an adapter:
 * for a test that reaches a real or fake daemon over it.
 */
export const testControlChannel: ControlChannel = {
  connect: (target) =>
    Effect.gen(function* () {
      const runtime = yield* SealantRuntime;
      return yield* liveControlChannel(runtime).connect(target);
    }).pipe(Effect.provide(SealantRuntimeLayer.layer)),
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

/** A scoped connection recorder: using a closed connection fails, as a real transport would. */
export const recordingControlChannel = (
  options: {
    readonly healthFailures?: number;
    readonly write?: Effect.Effect<void, RuntimeAdapterError>;
  } = {},
) => {
  const events: string[] = [];
  const writes: Array<readonly CredentialFileInjection[]> = [];
  let opened = 0;
  const channel: ControlChannel = {
    health: () => Effect.die("unexpected standalone health connection"),
    writeCredentialFiles: () => Effect.die("unexpected standalone credential connection"),
    connect: () =>
      Effect.gen(function* () {
        const connection = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const id = ++opened;
            events.push(`open:${id}`);
            return { id, open: true };
          }),
          (openedConnection) =>
            Effect.sync(() => {
              openedConnection.open = false;
              events.push(`close:${openedConnection.id}`);
            }),
        );
        return {
          health: Effect.suspend(() => {
            events.push(`health:${connection.id}`);
            return connection.id <= (options.healthFailures ?? 0)
              ? adapterFail("not ready")
              : Effect.void;
          }),
          writeCredentialFiles: (files: readonly CredentialFileInjection[]) =>
            Effect.gen(function* () {
              if (!connection.open)
                return yield* Effect.die("credential write on closed connection");
              events.push(`write:${connection.id}`);
              writes.push(files);
              yield* options.write ?? Effect.void;
            }),
        };
      }),
  };
  return { channel, events, writes };
};
