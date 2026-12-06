/**
 * Test seams over the Effect-shaped `RuntimeAdapter`.
 *
 *  - `runAdapterCall` / `promisedAdapter`: a test that drives a real adapter from an async body
 *    awaits its calls; a failure rejects with what failed inside the adapter (the
 *    `RuntimeAdapterError`'s `cause`), so assertions on its `code`, on a `LaunchRetainedError` or on
 *    a removal marker read as they did when the adapters returned Promises.
 *  - `effectAdapter`: a fake written as Promise methods, as an adapter: each call's rejection
 *    becomes the adapter's `RuntimeAdapterError`.
 *  - `openExitWatch`: an adapter's scoped `watchExits`, opened in a scope of its own that the
 *    returned `close` closes.
 */
import type { OciPublication, WorkspacePublication } from "@sealant/validators";
import { Cause, Effect, Exit, Option, Scope } from "effect";
import { vi } from "vitest";

import {
  type DockerExecutorNetworkHooks,
  type DockerWorkspaceSubnets,
  ExecutorReachError,
  WorkspaceSubnetError,
} from "./docker-runtime-adapter.js";
import {
  LaunchHookError,
  type RuntimeAdapterLaunchHooks,
  type RuntimeLaunchIdentity,
} from "./launch-retention.js";
import type {
  RuntimeAdapterExitWatch,
  RuntimeAdapterInspectInput,
  RuntimeAdapterInspectResult,
  RuntimeAdapterLaunchResult,
  RuntimeAdapterParkInput,
  RuntimeAdapterParkResult,
  RuntimeAdapterRecoverInput,
  RuntimeAdapterRecoverResult,
  RuntimeAdapterStopInput,
  RuntimeAdapterStopResult,
  RuntimeLaunch,
} from "./runtime-adapter.js";
import { adapterTry, type RuntimeAdapterError } from "./runtime-call.js";

/** One adapter call, awaited: rejects with what failed inside the adapter. */
export const runAdapterCall = async <A>(
  effect: Effect.Effect<A, RuntimeAdapterError>,
): Promise<A> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.findErrorOption(exit.cause);
  throw Option.isSome(failure) ? failure.value.cause : Cause.squash(exit.cause);
};

/**
 * Opens a scoped exit watch (`RuntimeAdapter.watchExits`) in a scope of its own. `close` closes
 * that scope, which stops the watch; it is idempotent, as a watch's caller expects.
 */
export const openExitWatch = (
  watch: Effect.Effect<void, never, Scope.Scope>,
): RuntimeAdapterExitWatch => {
  const scope = Effect.runSync(Scope.make());
  Effect.runSync(Scope.provide(scope)(watch));
  return { close: () => void Effect.runFork(Scope.close(scope, Exit.void)) };
};

/** The lifecycle calls a {@link promisedAdapter} awaits. */
type LifecycleCall = "launch" | "stop" | "inspect" | "recover" | "parkRetained" | "locate";

/** An Effect call's Promise form: the same arguments, its success awaited. */
type Promised<F> = F extends (...args: infer Args) => Effect.Effect<infer A, infer _E>
  ? (...args: Args) => Promise<A>
  : F extends ((...args: infer Args) => Effect.Effect<infer A, infer _E>) | undefined
    ? (...args: Args) => Promise<A>
    : never;

/**
 * A real adapter whose lifecycle calls a test's async body awaits (`runAdapterCall`); everything
 * else (`supports`, `watchExits`, the adapter's own helpers) is the adapter's own.
 */
export type PromisedAdapter<A> = Omit<A, LifecycleCall> & {
  readonly [K in LifecycleCall & keyof A]-?: Promised<A[K]>;
};

const LIFECYCLE: ReadonlySet<PropertyKey> = new Set<LifecycleCall>([
  "launch",
  "stop",
  "inspect",
  "recover",
  "parkRetained",
  "locate",
]);

export const promisedAdapter = <A extends object>(adapter: A): PromisedAdapter<A> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the proxy awaits exactly the lifecycle calls PromisedAdapter names and hands every other member through.
  new Proxy(adapter, {
    get: (target, property) => {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const call = (...args: unknown[]): unknown => Reflect.apply(value, target, args);
      return LIFECYCLE.has(property)
        ? (...args: unknown[]) =>
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every lifecycle call of a RuntimeAdapter returns Effect<_, RuntimeAdapterError>.
            runAdapterCall(call(...args) as Effect.Effect<unknown, RuntimeAdapterError>)
        : call;
    },
  }) as unknown as PromisedAdapter<A>;

/** A fake adapter's calls, written as Promises. */
export interface PromiseAdapterFake<P extends WorkspacePublication> {
  readonly launch?: (
    input: RuntimeLaunch<P>,
    hooks?: RuntimeAdapterLaunchHooks,
  ) => Promise<RuntimeAdapterLaunchResult>;
  /**
   * Declared with a second parameter, it is handed the call's signal, which aborts when the
   * calling fiber is interrupted.
   */
  readonly stop?: (
    input: RuntimeAdapterStopInput,
    options?: { readonly signal: AbortSignal },
  ) => Promise<RuntimeAdapterStopResult>;
  readonly inspect?: (input: RuntimeAdapterInspectInput) => Promise<RuntimeAdapterInspectResult>;
  readonly recover?: (input: RuntimeAdapterRecoverInput) => Promise<RuntimeAdapterRecoverResult>;
  readonly parkRetained?: (input: RuntimeAdapterParkInput) => Promise<RuntimeAdapterParkResult>;
  readonly locate?: (input: {
    readonly runId: string;
  }) => Promise<RuntimeLaunchIdentity | undefined>;
}

/** One fake call, written as a Promise. */
export type PromiseLaunch = NonNullable<PromiseAdapterFake<OciPublication>["launch"]>;
export type PromiseStop = NonNullable<PromiseAdapterFake<OciPublication>["stop"]>;
export type PromiseInspect = NonNullable<PromiseAdapterFake<OciPublication>["inspect"]>;
export type PromiseRecover = NonNullable<PromiseAdapterFake<OciPublication>["recover"]>;
export type PromisePark = NonNullable<PromiseAdapterFake<OciPublication>["parkRetained"]>;
export type PromiseLocate = NonNullable<PromiseAdapterFake<OciPublication>["locate"]>;

const missing = (call: string) => () => Promise.reject(new Error(`The fake has no ${call}.`));

/**
 * A fake written as Promise methods, as the Effect-shaped calls an adapter has. Only the calls the
 * fake defines are there; `launch` and `stop` reject when the fake leaves them out.
 */
export const effectCalls = <P extends WorkspacePublication>(fake: PromiseAdapterFake<P>) => {
  const launch = fake.launch ?? missing("launch");
  const stop = fake.stop ?? missing("stop");
  const { inspect, recover, parkRetained, locate } = fake;
  // Each call is a spy of its own, so a test asserts on the adapter's calls as it did on the fake.
  return {
    launch: vi.fn((input: RuntimeLaunch<P>, hooks?: RuntimeAdapterLaunchHooks) =>
      adapterTry(() => launch(input, hooks)),
    ),
    // A fake that takes a second parameter is handed the call's signal, as the runtime is.
    stop: vi.fn((input: RuntimeAdapterStopInput) =>
      adapterTry((signal) => (stop.length >= 2 ? stop(input, { signal }) : stop(input))),
    ),
    ...(inspect === undefined
      ? {}
      : {
          inspect: vi.fn((input: RuntimeAdapterInspectInput) => adapterTry(() => inspect(input))),
        }),
    ...(recover === undefined
      ? {}
      : {
          recover: vi.fn((input: RuntimeAdapterRecoverInput) => adapterTry(() => recover(input))),
        }),
    ...(parkRetained === undefined
      ? {}
      : {
          parkRetained: vi.fn((input: RuntimeAdapterParkInput) =>
            adapterTry(() => parkRetained(input)),
          ),
        }),
    ...(locate === undefined
      ? {}
      : {
          locate: vi.fn((input: { readonly runId: string }) => adapterTry(() => locate(input))),
        }),
  };
};

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const promisedHook =
  (run: (identity: RuntimeLaunchIdentity) => Promise<unknown>) =>
  (identity: RuntimeLaunchIdentity) =>
    Effect.tryPromise({
      try: () => run(identity),
      catch: (cause) => new LaunchHookError({ message: messageOf(cause), cause }),
    }).pipe(Effect.asVoid);

/** A test's launch hooks written as Promises, as the Effect hooks a launch takes. */
export const effectHooks = (hooks: {
  readonly onStarted?: (identity: RuntimeLaunchIdentity) => Promise<unknown>;
  readonly onReady?: (identity: RuntimeLaunchIdentity) => Promise<unknown>;
}): RuntimeAdapterLaunchHooks => {
  const { onStarted, onReady } = hooks;
  return {
    ...(onStarted === undefined ? {} : { onStarted: promisedHook(onStarted) }),
    ...(onReady === undefined ? {} : { onReady: promisedHook(onReady) }),
  };
};

const subnetFailure = (cause: unknown) =>
  new WorkspaceSubnetError({ message: messageOf(cause), cause });

/** A test's subnet pool written as Promises, as the Effect pool the Docker adapter takes. */
export const effectSubnets = (pool: {
  readonly allocate: (input: { readonly name: string; readonly owner: string }) => Promise<string>;
  readonly release: (name: string) => Promise<void>;
}): DockerWorkspaceSubnets => {
  return {
    allocate: (input) =>
      Effect.tryPromise({ try: () => pool.allocate(input), catch: subnetFailure }),
    release: (name) => Effect.tryPromise({ try: () => pool.release(name), catch: subnetFailure }),
  };
};

const reachFailure = (cause: unknown) =>
  new ExecutorReachError({ message: messageOf(cause), cause });

/** A test's executor network hooks written as Promises, as the Effect hooks the Docker adapter takes. */
export const effectNetworkHooks = (hooks: {
  readonly launched: (input: {
    readonly runId: string | undefined;
    readonly executor: string;
  }) => Promise<void>;
  readonly removed: (executor: string) => Promise<void>;
}): DockerExecutorNetworkHooks => {
  return {
    launched: (input) =>
      Effect.tryPromise({ try: () => hooks.launched(input), catch: reachFailure }),
    removed: (executor) =>
      Effect.tryPromise({ try: () => hooks.removed(executor), catch: reachFailure }),
  };
};

/** A fake's optional calls alone (`inspect`, `recover`, `parkRetained`, `locate`), as Effects. */
export const effectOptionalCalls = (
  fake: Omit<PromiseAdapterFake<OciPublication>, "launch" | "stop">,
) => {
  const { launch: _launch, stop: _stop, ...optional } = effectCalls(fake);
  return optional;
};

/**
 * A launch hook, called from a fake's Promise-shaped launch: rejects with what failed in the
 * caller's hook, as the hook did when hooks were Promises.
 */
export const callHook = async (
  hook: ((identity: RuntimeLaunchIdentity) => Effect.Effect<void, LaunchHookError>) | undefined,
  identity: RuntimeLaunchIdentity,
): Promise<void> => {
  if (hook === undefined) return;
  const exit = await Effect.runPromiseExit(hook(identity));
  if (Exit.isSuccess(exit)) return;
  const failure = Cause.findErrorOption(exit.cause);
  throw Option.isSome(failure) ? failure.value.cause : Cause.squash(exit.cause);
};
