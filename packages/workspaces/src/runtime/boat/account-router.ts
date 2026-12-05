import type { NativeCatalogStoreError } from "@sealant/db";
import type { NativeBuildOwnership, NativePublication } from "@sealant/validators";
import { Effect, type Scope } from "effect";

import {
  NativeCatalogError,
  type BoatNativeCatalogService,
  type NativeAcquireInput,
} from "../../images/boat/catalog/service.js";
import { withLaunchTelemetry, type DaemonSentryConfig } from "../daemon-telemetry.js";
import {
  failLaunch,
  type RuntimeAdapterLaunchHooks,
  type RuntimeLaunchIdentity,
} from "../launch-retention.js";
import {
  removalRefused,
  type RuntimeAdapter,
  type RuntimeAdapterInspectInput,
  type RuntimeAdapterInspectResult,
  type RuntimeAdapterLaunchResult,
  type RuntimeAdapterRecoverInput,
  type RuntimeAdapterRecoverResult,
  type RuntimeAdapterStopInput,
  type RuntimeAdapterStopResult,
  type RuntimeLaunch,
} from "../runtime-adapter.js";
import { type RuntimeAdapterError, runtimeAdapterError } from "../runtime-call.js";
import type { BoatAccountId } from "./accounts.js";
import {
  BoatAdapterError,
  boatAdapterSupports,
  type BoatAccountUnavailable,
  type BoatRuntimeAdapter,
} from "./adapter.js";
import { BoatControlError, type BoatControlMaterial } from "./control-material/service.js";

/** What one Boat account runs in this process: its adapter, its control, its image catalog. */
export interface BoatAccountStack {
  readonly accountId: BoatAccountId;
  readonly deploymentId: string;
  /** Absent on a worker that only resolves creates (the Boat key and no builder or gateway). */
  readonly adapter: BoatRuntimeAdapter | undefined;
  readonly control: BoatControlMaterial["Service"] | undefined;
  /**
   * The account's image catalog, made on first use: a stored account's catalog and builder exist
   * only once it launches (or holds images to remove). `undefined` where this worker builds none.
   */
  readonly catalog: () => Effect.Effect<
    BoatNativeCatalogService | undefined,
    BoatAccountUnavailable
  >;
}

/** A stack found for a call; a store that could not be read fails it. */
type StackLookup = Effect.Effect<BoatAccountStack | undefined, BoatAccountUnavailable>;

/** How a call finds the stack of the account it is for. */
export interface BoatAccountStacks {
  /**
   * The stack of an account, for a launch: `undefined` for an unknown or removed account, one
   * whose removal was asked, or the default account on an install that has no env key.
   */
  readonly launching: (accountId: BoatAccountId) => StackLookup;
  /** The stack of the account a run was created under, whatever has become of the account since. */
  readonly ofRun: (runId: string) => StackLookup;
  /** The stack of the account whose run names this VM; `undefined` when no run does. */
  readonly ofSandbox: (sandboxId: string) => StackLookup;
  /** The stack of the account whose catalog owns this deployment label. */
  readonly ofDeployment: (deploymentId: string) => StackLookup;
  /** The install's default account's stack, where it has one. */
  readonly fallback: BoatAccountStack | undefined;
}

/** The account a workspace's spec names, or the install's default one. */
export const boatAccountOf = (blueprint: {
  readonly runtime: { readonly boatAccountId?: string | undefined };
}): BoatAccountId => blueprint.runtime.boatAccountId ?? null;

const accountUnavailable = () =>
  new BoatAdapterError({
    code: "admission-refused",
    diagnostic: {
      step: "prepare-launch",
      errorClass: "BoatAdapterError",
      code: "account-unavailable",
    },
  });

/**
 * Boat's one runtime adapter on a worker, over every Boat account of the install. A launch runs in
 * the account its workspace's spec names (`runtime.boatAccountId`, absent: the default account);
 * every later call for a run (stop, inspect, recover, locate) goes to the account the run was
 * created under, found from its row, so a run never leaves its account and never meets another
 * account's key. What a VM no run of this install names is answered as the default account's
 * adapter answers it.
 */
export class BoatAccountRouterAdapter implements RuntimeAdapter<NativePublication> {
  readonly id = "boat" as const;
  readonly stopRequestBeforeDrain = true;
  readonly reportsMissingAsLost = true;
  readonly recoverAnswersUnstarted = true;

  constructor(
    private readonly options: {
      readonly stacks: BoatAccountStacks;
      /** Whether this install has a resource gateway: the same for every account. */
      readonly resourceGateway: boolean;
      /** Where workspace daemons report telemetry, when configured on the worker. */
      readonly daemonTelemetry?: DaemonSentryConfig;
    },
  ) {}

  supports(input: Parameters<RuntimeAdapter<NativePublication>["supports"]>[0]) {
    return boatAdapterSupports(input, this.options.resourceGateway);
  }

  readonly launch = (
    raw: RuntimeLaunch<NativePublication>,
    hooks?: RuntimeAdapterLaunchHooks,
  ): Effect.Effect<RuntimeAdapterLaunchResult, RuntimeAdapterError> => {
    const { stacks, daemonTelemetry } = this.options;
    return Effect.gen(function* () {
      // The launching fiber is current here (`withLaunchTelemetry`).
      const launch = withLaunchTelemetry(raw, daemonTelemetry);
      const stack = yield* stacks
        .launching(boatAccountOf(launch.blueprint))
        .pipe(Effect.orElseSucceed(() => undefined));
      // Refused before anything is asked of Boat: no VM exists, and none is made.
      if (stack?.adapter === undefined)
        return yield* failLaunch({
          blueprint: launch.blueprint,
          identity: undefined,
          runtime: "running",
          error: runtimeAdapterError(accountUnavailable()),
        });
      return yield* stack.adapter.launch(launch, hooks);
    });
  };

  readonly locate = (input: {
    readonly runId: string;
  }): Effect.Effect<RuntimeLaunchIdentity | undefined, RuntimeAdapterError> =>
    this.options.stacks.ofRun(input.runId).pipe(
      Effect.mapError(runtimeAdapterError),
      Effect.flatMap((stack) =>
        stack?.adapter === undefined ? Effect.succeed(undefined) : stack.adapter.locate(input),
      ),
    );

  /** The adapter that answers for a VM: its run's account's, or the default one's. */
  readonly #forSandbox = (
    sandboxId: string,
  ): Effect.Effect<BoatRuntimeAdapter | undefined, BoatAccountUnavailable> =>
    this.options.stacks
      .ofSandbox(sandboxId)
      .pipe(Effect.map((stack) => stack?.adapter ?? this.options.stacks.fallback?.adapter));

  readonly stop = (
    input: RuntimeAdapterStopInput,
  ): Effect.Effect<RuntimeAdapterStopResult, RuntimeAdapterError> =>
    this.#forSandbox(input.resourceId).pipe(
      Effect.mapError(() =>
        runtimeAdapterError(removalRefused(new BoatAdapterError({ code: "close-unavailable" }))),
      ),
      Effect.flatMap((adapter) =>
        adapter === undefined
          ? Effect.fail(
              runtimeAdapterError(
                removalRefused(new BoatAdapterError({ code: "target-mismatch" })),
              ),
            )
          : adapter.stop(input),
      ),
    );

  readonly inspect = (
    input: RuntimeAdapterInspectInput,
  ): Effect.Effect<RuntimeAdapterInspectResult, RuntimeAdapterError> =>
    // Unknown is never an exit and never absence.
    this.#forSandbox(input.resourceId).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap(
        (adapter): Effect.Effect<RuntimeAdapterInspectResult, RuntimeAdapterError> =>
          adapter === undefined ? Effect.succeed({ state: "running" }) : adapter.inspect(input),
      ),
    );

  readonly recover = (
    input: RuntimeAdapterRecoverInput,
  ): Effect.Effect<RuntimeAdapterRecoverResult, RuntimeAdapterError> =>
    this.#forSandbox(input.resourceId).pipe(
      Effect.mapError(runtimeAdapterError),
      Effect.flatMap((adapter) =>
        adapter === undefined
          ? Effect.succeed({
              outcome: "unsupported" as const,
              detail: `no Boat run of this install names VM ${input.resourceId}; it is not this adapter's to recover`,
            })
          : adapter.recover(input),
      ),
    );
}

const catalogUnavailable = (detail: string) =>
  new NativeCatalogError({ code: "invalid-input", detail });

/**
 * Boat's image catalog over every account of the install: each account's saved images live in
 * that Boat account, so each has its own publications (keyed by its deployment label) and its own
 * builds. An acquire runs in the account the workspace's spec names, and builds there on that
 * account's first launch. Pins are the catalog repository's and the same for every account.
 */
export const boatAccountCatalog = (input: {
  readonly stacks: BoatAccountStacks;
  /** The repository-level pin writes, which no account's builder takes part in. */
  readonly pins: Pick<BoatNativeCatalogService, "markConsumer" | "release">;
}): BoatNativeCatalogService => {
  const catalogOf = (stack: StackLookup, detail: string) =>
    stack.pipe(
      Effect.flatMap((found) =>
        found === undefined ? Effect.succeed(undefined) : found.catalog(),
      ),
      Effect.mapError(() => catalogUnavailable(detail)),
      Effect.flatMap((catalog) =>
        catalog === undefined ? Effect.fail(catalogUnavailable(detail)) : Effect.succeed(catalog),
      ),
    );
  const byDeployment = (deploymentId: string) =>
    catalogOf(input.stacks.ofDeployment(deploymentId), "boat-account-unavailable");
  return {
    acquire: (acquire: NativeAcquireInput) =>
      catalogOf(
        input.stacks.launching(boatAccountOf(acquire.spec)),
        "boat-account-unavailable",
      ).pipe(Effect.flatMap((catalog) => catalog.acquire(acquire))),
    markConsumer: input.pins.markConsumer,
    release: input.pins.release,
    withdraw: (ownership: NativeBuildOwnership) =>
      byDeployment(ownership.key.deploymentId).pipe(
        Effect.flatMap((catalog) => catalog.withdraw(ownership)),
      ),
    // Retention is per account: the worker's Boat sweep runs each account's own catalog's
    // `reap`, which knows the account's deployment and the workspaces that run in it.
    reap: () =>
      Effect.fail<NativeCatalogError | NativeCatalogStoreError>(
        catalogUnavailable("reap-per-account"),
      ),
    reconcile: () =>
      Effect.fail<NativeCatalogError | NativeCatalogStoreError>(
        catalogUnavailable("reconcile-per-account"),
      ),
  };
};

/**
 * Boat control material over every account of the install: each connection is opened by the
 * account its run was created under, with that account's key, and refused for a run no account
 * of this install has.
 */
export const boatAccountControl = <E>(
  /**
   * The control of the account a run was created under, held for the call's scope: a map of
   * account controls keeps the one in use until the call has finished with it.
   */
  ofRun: (
    runId: string,
  ) => Effect.Effect<BoatControlMaterial["Service"] | undefined, E, Scope.Scope>,
): BoatControlMaterial["Service"] => {
  const routed = <A>(
    runId: string,
    use: (control: BoatControlMaterial["Service"]) => Effect.Effect<A, BoatControlError>,
  ) =>
    ofRun(runId).pipe(
      Effect.mapError(() => new BoatControlError({ reason: "unavailable" })),
      Effect.flatMap((control) =>
        control === undefined
          ? Effect.fail(new BoatControlError({ reason: "refused" }))
          : use(control),
      ),
      Effect.scoped,
    );
  return {
    connectMaterial: (runId, sandboxId) =>
      routed(runId, (control) => control.connectMaterial(runId, sandboxId)),
    drainMaterial: (runId, sandboxId) =>
      routed(runId, (control) => control.drainMaterial(runId, sandboxId)),
  };
};
