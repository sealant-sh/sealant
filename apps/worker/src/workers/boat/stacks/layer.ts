import { BoatRunRepo, BoatWalletRepo, createBoatWalletOf } from "@sealant/db";
import {
  BoatAccountUnavailable,
  liveControlChannel,
  SealantRuntime,
  type BoatAccountId,
  type BoatAccountStacks,
} from "@sealant/workspaces";
import { captureServices } from "@sealant/workspaces";
import { Effect, Layer, type Scope } from "effect";

import { BoatAccounts } from "../accounts/service.js";
import { BoatAssemblyInputs } from "../inputs.js";
import type { AssemblyContext } from "../owners.js";
import { stackFailure, type BoatStack, type StackCall } from "../shared.js";
import { makeStack } from "../stack.js";
import { BoatStacks } from "./service.js";

/** A lookup's failure as the account router reads it: the account could not be had. */
const unavailable = (error: { readonly message: string }) =>
  new BoatAccountUnavailable({ message: error.message, cause: error });

// Untraced, as every piece of the worker's Boat: the context it captures for later calls must hold
// no span of its own, or every Boat call the worker makes from then on would be a child of the
// worker's start.

/**
 * Accounts whose stacks are built at once. Each build reads the account from the database and may
 * open its Boat client; 8 keeps a sweep over many accounts well inside the worker's database pool
 * (postgres.js's default of 10 connections) and Boat's per-key request rate.
 */
const ACCOUNTS_AT_ONCE = 8;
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
   * call runs on them.
   */
  const context = yield* captureServices<AssemblyContext>();
  // The adapters write credential files over the worker's own control runtime.
  const control = liveControlChannel(yield* SealantRuntime);
  const onAssembly = <A, E>(effect: Effect.Effect<A, E, AssemblyContext>): StackCall<A> =>
    effect.pipe(Effect.provideContext(context), Effect.mapError(stackFailure));

  const createWallet = (accountId: BoatAccountId) =>
    accountId === null
      ? onAssembly(Effect.flatMap(BoatWalletRepo, (repo) => repo.installWallet())).pipe(
          Effect.map((stored) =>
            createBoatWalletOf(stored?.organization ?? null, stored?.keyKind ?? null),
          ),
        )
      : directory.account(accountId).pipe(
          Effect.mapError(stackFailure),
          Effect.map((account) =>
            account === undefined
              ? ({ kind: "unresolved" } as const)
              : createBoatWalletOf(account.organization, account.keyKind),
          ),
        );
  const deps = { accounts, input, context, control, createWallet };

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

  /** Each stored account's stack, made once per process; nothing kept for an unknown one. */
  const stored = new Map<string, BoatStack>();
  const stackOf = (accountId: BoatAccountId): StackCall<BoatStack | undefined> => {
    if (accountId === null) return Effect.succeed(fallback);
    const known = stored.get(accountId);
    if (known !== undefined) return Effect.succeed(known);
    return directory.provider(accountId).pipe(
      Effect.mapError(stackFailure),
      Effect.map((provider) => {
        if (provider === undefined) return undefined;
        // Two calls that both found none made one each: the first kept is the one every later
        // call gets.
        const made = stored.get(accountId) ?? makeStack(deps, provider);
        stored.set(accountId, made);
        return made;
      }),
    );
  };
  const ofRun = (runId: string) =>
    onAssembly(Effect.flatMap(BoatRunRepo, (runs) => runs.get(runId))).pipe(
      Effect.flatMap((found) =>
        found === undefined ? Effect.succeed(undefined) : stackOf(found.accountId),
      ),
    );
  const routing: BoatAccountStacks = {
    fallback,
    launching: (accountId) =>
      (accountId === null
        ? Effect.succeed(fallback)
        : directory.account(accountId).pipe(
            Effect.mapError(stackFailure),
            Effect.flatMap((account) =>
              account === undefined || account.removalRequestedAt !== null
                ? Effect.succeed(undefined)
                : stackOf(accountId),
            ),
          )
      ).pipe(Effect.mapError(unavailable)),
    ofRun: (runId) => ofRun(runId).pipe(Effect.mapError(unavailable)),
    ofSandbox: (sandboxId) =>
      onAssembly(Effect.flatMap(BoatRunRepo, (runs) => runs.locateSandbox(sandboxId))).pipe(
        Effect.flatMap(([only, other]) => {
          if (only === undefined) return Effect.succeed(undefined);
          if (other !== undefined)
            return Effect.fail(
              stackFailure(new Error("Two Boat runs of this install name one VM.")),
            );
          return stackOf(only.accountId);
        }),
        Effect.mapError(unavailable),
      ),
    ofDeployment: (deploymentId) =>
      directory.accountOfDeployment(deploymentId).pipe(
        Effect.mapError(stackFailure),
        Effect.flatMap((accountId) =>
          accountId === undefined ? Effect.succeed(undefined) : stackOf(accountId),
        ),
        Effect.mapError(unavailable),
      ),
  };
  /** The default account, and every stored account that has runs or is being removed. */
  const swept = (): StackCall<readonly BoatStack[]> =>
    Effect.gen(function* () {
      const listed = [
        ...(yield* directory.listWithRuns().pipe(Effect.mapError(stackFailure))),
        ...(yield* directory.listRemoving().pipe(Effect.mapError(stackFailure))),
      ];
      const ids = [...new Set(listed.map((account) => account.id))];
      // One account that cannot be had now is skipped; the others are swept.
      const built = yield* Effect.forEach(
        ids,
        (id) => stackOf(id).pipe(Effect.orElseSucceed(() => undefined)),
        { concurrency: ACCOUNTS_AT_ONCE },
      );
      return [fallback, ...built].filter((stack): stack is BoatStack => stack !== undefined);
    });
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
