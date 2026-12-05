import { BoatRunRepo, BoatWalletRepo, createBoatWalletOf } from "@sealant/db";
import {
  liveControlChannel,
  type BoatAccountId,
  type BoatAccountStacks,
  type SealantRuntime,
} from "@sealant/workspaces";
import { Effect, FiberSet, Layer, type Scope } from "effect";

import { BoatAccounts } from "../accounts/service.js";
import { BoatAssemblyInputs } from "../inputs.js";
import type { AssemblyContext } from "../owners.js";
import type { BoatStack } from "../shared.js";
import { makeStack } from "../stack.js";
import { BoatStacks } from "./service.js";

// Untraced, as every piece of the worker's Boat: the context it captures for later calls must hold
// no span of its own, or every Boat call the worker makes from then on would be a child of the
// worker's start.
export const make: Effect.Effect<
  BoatStacks["Service"],
  never,
  BoatAccounts | BoatAssemblyInputs | AssemblyContext | SealantRuntime | Scope.Scope
> = Effect.gen(function* () {
  const accounts = yield* BoatAccounts;
  const input = yield* BoatAssemblyInputs;
  const { directory, defaultProvider } = accounts;
  /**
   * The worker's own services (its pool, its cipher, its observers), the repositories the assembly
   * reads and the maps of each account's owners and catalogs: every Boat read, sweep and adapter
   * call runs on them, as fibers this layer's scope interrupts when it closes.
   */
  const context = yield* Effect.context<AssemblyContext>();
  const runAssembly = yield* FiberSet.makeRuntimePromise<AssemblyContext>();
  // The adapters write credential files over the worker's own control runtime.
  const control = liveControlChannel(yield* FiberSet.makeRuntimePromise<SealantRuntime>());

  const createWallet = async (accountId: BoatAccountId) => {
    if (accountId === null) {
      const stored = await runAssembly(
        Effect.flatMap(BoatWalletRepo, (repo) => repo.installWallet()),
      );
      return createBoatWalletOf(stored?.organization ?? null, stored?.keyKind ?? null);
    }
    const account = await directory.account(accountId);
    return account === undefined
      ? ({ kind: "unresolved" } as const)
      : createBoatWalletOf(account.organization, account.keyKind);
  };
  const deps = { accounts, input, runAssembly, context, control, createWallet };

  // The install's own account, where the worker has its key.
  const fallback =
    defaultProvider === undefined
      ? undefined
      : makeStack(deps, {
          accountId: null,
          deploymentId: defaultProvider.deploymentId,
          builderOwner: defaultProvider.builderOwner,
          api: defaultProvider.api,
        });

  const stored = new Map<string, Promise<BoatStack | undefined>>();
  const stackOf = (accountId: BoatAccountId): Promise<BoatStack | undefined> => {
    if (accountId === null) return Promise.resolve(fallback);
    let stack = stored.get(accountId);
    if (stack === undefined) {
      stack = directory
        .provider(accountId)
        .then((provider) => (provider === undefined ? undefined : makeStack(deps, provider)));
      stored.set(accountId, stack);
      const pending = stack;
      // Nothing known of it yet (an unknown id, a store that failed): asked again next time.
      void (async () => {
        if (
          (await pending.catch(() => undefined)) === undefined &&
          stored.get(accountId) === pending
        )
          stored.delete(accountId);
      })();
    }
    return stack;
  };
  const ofRun = async (runId: string) => {
    const found = await runAssembly(Effect.flatMap(BoatRunRepo, (runs) => runs.get(runId)));
    return found === undefined ? undefined : stackOf(found.accountId);
  };
  const routing: BoatAccountStacks = {
    fallback,
    launching: async (accountId) => {
      if (accountId === null) return fallback;
      const account = await directory.account(accountId);
      if (account === undefined || account.removalRequestedAt !== null) return undefined;
      return stackOf(accountId);
    },
    ofRun,
    ofSandbox: async (sandboxId) => {
      const found = await runAssembly(
        Effect.flatMap(BoatRunRepo, (runs) => runs.locateSandbox(sandboxId)),
      );
      const [only, other] = found;
      if (only === undefined) return undefined;
      if (other !== undefined) throw new Error("Two Boat runs of this install name one VM.");
      return stackOf(only.accountId);
    },
    ofDeployment: async (deploymentId) => {
      const accountId = await directory.accountOfDeployment(deploymentId);
      return accountId === undefined ? undefined : stackOf(accountId);
    },
  };
  /** The default account, and every stored account that has runs or is being removed. */
  const swept = async (): Promise<readonly BoatStack[]> => {
    const listed = [...(await directory.listWithRuns()), ...(await directory.listRemoving())];
    const ids = [...new Set(listed.map((account) => account.id))];
    const built = await Promise.all(ids.map((id) => stackOf(id).catch(() => undefined)));
    return [fallback, ...built].filter((stack): stack is BoatStack => stack !== undefined);
  };
  return BoatStacks.of({
    fallback,
    stackOf,
    ofRun,
    routing,
    swept,
    forget: (accountId) => {
      stored.delete(accountId);
    },
    createWallet,
  });
});

/** Over the worker's settings, inputs, repositories and the maps of each account's owners. */
export const layer: Layer.Layer<
  BoatStacks,
  never,
  BoatAccounts | BoatAssemblyInputs | AssemblyContext | SealantRuntime
> = Layer.effect(BoatStacks, make);
