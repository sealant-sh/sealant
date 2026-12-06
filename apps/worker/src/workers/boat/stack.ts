/**
 * One account's stack on this worker: what the assembly asks of the account's owners and catalogs,
 * each call run on them through the maps, which build them on first use and release them when
 * idle. It holds no built service itself, so an account released while idle is simply built again.
 */
import { access } from "node:fs/promises";

import type { BoatCreateWallet } from "@sealant/db";
import {
  BoatAccountUnavailable,
  BoatControlError,
  BoatControlMaterial,
  BoatConvergence,
  BoatNativeCatalog,
  BoatNativeCatalogLayer,
  BoatNativeCatalogTarget,
  BoatResources,
  BoatRuntimeAdapter,
  BoatVmReconciler,
  installBuildApi,
  verifyBoatBearers,
  type BoatAccountId,
  type BoatAccountProvider,
  type BoatNativeCatalogService,
  type ControlChannel,
  type NativeCatalogSweep,
} from "@sealant/workspaces";
import { type Context, Effect } from "effect";

import type { BoatAccountsService } from "./accounts/service.js";
import { accountOwners, imageCatalog, type AssemblyContext } from "./owners.js";
import {
  RETENTION_PAGE,
  RETENTION_PAGES,
  accountKey,
  catalogKey,
  catalogStoreUnavailable,
  catalogUnavailable,
  stackFailure,
  type AssemblyServices,
  BoatOwnersUnavailable,
  type BoatAssemblyInput,
  type BoatStack,
  type StackCall,
  type StackServices,
} from "./shared.js";

/** What one account's stack is built from. */
export interface StackDeps {
  readonly accounts: BoatAccountsService;
  readonly input: BoatAssemblyInput;
  /**
   * The assembly's services, captured once: every call of the stack runs on them, beside the
   * account's owners from the keyed map, so its callers need neither.
   */
  readonly context: Context.Context<AssemblyContext>;
  /** The live control channel for the adapter's credential files, on the worker's runtime. */
  readonly control: ControlChannel;
  /** The wallet an account creates in now (the install's own key's: `null`). */
  readonly createWallet: (accountId: BoatAccountId) => StackCall<BoatCreateWallet>;
}

export const makeStack = (deps: StackDeps, provider: BoatAccountProvider): BoatStack => {
  const { context, createWallet, input } = deps;
  const {
    allocationsOnly,
    gateway,
    launches,
    journalDirectory,
    directory,
    envAccount,
    makeBuilder,
  } = deps.accounts;
  const { accountId, deploymentId } = provider;
  const cursors: BoatStack["cursors"] = {};
  const key = accountKey(accountId);
  /** One call on the assembly's services alone. */
  const onAssembly = <A, E>(effect: Effect.Effect<A, E, AssemblyContext>): StackCall<A> =>
    effect.pipe(Effect.provideContext(context), Effect.mapError(stackFailure));
  /**
   * One call on the account's owners, from the keyed map, beside the assembly's services: the
   * adapter's effects yield the assembly's repositories (`BoatRunRepo`, the capture drains, the
   * runtime instances) beside the owners (`BoatAdapterServices`).
   */
  const onStack = <A, E>(
    effect: Effect.Effect<A, E, StackServices | AssemblyServices>,
  ): Effect.Effect<A, E | BoatOwnersUnavailable> =>
    effect.pipe(Effect.provide(accountOwners(key)), Effect.provideContext(context));
  const runStack = <A, E>(
    effect: Effect.Effect<A, E, StackServices | AssemblyServices>,
  ): StackCall<A> => onStack(effect).pipe(Effect.mapError(stackFailure));
  if (allocationsOnly) {
    const stack: BoatStack = {
      accountId,
      deploymentId,
      adapter: undefined,
      control: undefined,
      catalog: () => Effect.succeed(undefined),
      reconcileAllocations: (page) =>
        runStack(Effect.flatMap(BoatVmReconciler, (vms) => vms.reconcile(page))),
      reconcileConvergence: undefined,
      reconcileResources: undefined,
      reconcileCatalog: undefined,
      reapImages: undefined,
      catalogIn: undefined,
      reconcileBuild: undefined,
      reach: undefined,
      reopenCarriers: undefined,
      verifyBearers: undefined,
      applyLink: undefined,
      cursors,
    };
    return stack;
  }
  // One adapter per account: every stop, inspection and recovery of a Boat run goes through
  // the shared paths with its account's, on a worker that launches Boat workspaces and on one
  // that only holds their gateway (whose tunnels no other worker can release).
  const adapter = new BoatRuntimeAdapter({
    deploymentId,
    ...(accountId === null ? {} : { accountId }),
    provide: (effect) =>
      onStack(effect).pipe(
        Effect.catchIf(
          (error) => error instanceof BoatOwnersUnavailable,
          (error) =>
            Effect.fail(new BoatAccountUnavailable({ message: error.message, cause: error })),
        ),
      ),
    control: deps.control,
    resourceGateway: gateway !== undefined,
    ...(input.daemonTelemetry === undefined ? {} : { daemonTelemetry: input.daemonTelemetry }),
  });
  /** Control material from the account's owners; owners that cannot be built are unavailable. */
  const material =
    (which: "connectMaterial" | "drainMaterial") => (runId: string, sandboxId: string) =>
      Effect.flatMap(BoatControlMaterial, (owned) => owned[which](runId, sandboxId)).pipe(
        Effect.provide(accountOwners(key)),
        Effect.provideContext(context),
        Effect.catchTag("BoatOwnersUnavailable", () =>
          Effect.fail(new BoatControlError({ reason: "unavailable" })),
        ),
      );
  const control = BoatControlMaterial.of({
    connectMaterial: material("connectMaterial"),
    drainMaterial: material("drainMaterial"),
  });
  const journals = journalDirectory(accountId);
  /**
   * The account's catalog of one wallet, each call run on it through the map. Its owners failing
   * to build after it was released (the account's key no longer opens) fails the call.
   */
  const catalogOn = (wallet: string | null): BoatNativeCatalogService => {
    const on = <A, E>(use: (catalog: BoatNativeCatalogService) => Effect.Effect<A, E>) =>
      Effect.flatMap(BoatNativeCatalog, use).pipe(
        Effect.provide(imageCatalog(catalogKey(accountId, wallet))),
        Effect.provideContext(context),
      );
    return {
      acquire: (request) =>
        on((catalog) => catalog.acquire(request)).pipe(
          Effect.catchTag("BoatOwnersUnavailable", catalogUnavailable),
        ),
      // A pin's callers retry a typed failure on their next pass; owners that cannot be built
      // now (the account's key no longer opens) are that, not a defect that ends the pass.
      markConsumer: (consumer, publicationId, state) =>
        on((catalog) => catalog.markConsumer(consumer, publicationId, state)).pipe(
          Effect.catchTag("BoatOwnersUnavailable", catalogStoreUnavailable("markConsumer")),
        ),
      release: (consumer, publicationId) =>
        on((catalog) => catalog.release(consumer, publicationId)).pipe(
          Effect.catchTag("BoatOwnersUnavailable", catalogStoreUnavailable("release")),
        ),
      withdraw: (ownership) =>
        on((catalog) => catalog.withdraw(ownership)).pipe(
          Effect.catchTag("BoatOwnersUnavailable", catalogUnavailable),
        ),
      reap: (policy) =>
        on((catalog) => catalog.reap(policy)).pipe(
          Effect.catchTag("BoatOwnersUnavailable", catalogUnavailable),
        ),
      reconcile: (page) =>
        on((catalog) => catalog.reconcile(page)).pipe(
          Effect.catchTag("BoatOwnersUnavailable", catalogUnavailable),
        ),
      reconcilePublication: (publicationId) =>
        on((catalog) =>
          catalog.reconcilePublication === undefined
            ? Effect.succeed(undefined)
            : catalog.reconcilePublication(publicationId),
        ).pipe(Effect.catchTag("BoatOwnersUnavailable", catalogUnavailable)),
    };
  };
  /** Whether a catalog of this account's was built here in this process. */
  let catalogUsed = false;
  /**
   * The catalog of the account's images recorded in `wallet` (null: none), whatever the account
   * names now. Built here, so a catalog that cannot be made fails this call; the map then keeps
   * it for the calls on it.
   */
  const catalogIn = (wallet: string | null): StackCall<BoatNativeCatalogService> =>
    onAssembly(Effect.provide(Effect.void, imageCatalog(catalogKey(accountId, wallet)))).pipe(
      Effect.map(() => {
        catalogUsed = true;
        return catalogOn(wallet);
      }),
    );
  const catalogOf = (): StackCall<BoatNativeCatalogService | undefined> =>
    Effect.gen(function* () {
      if (!launches || journals === undefined || provider.builderOwner === undefined)
        return undefined;
      const wallet = yield* createWallet(accountId);
      return wallet.kind === "unresolved" ? undefined : yield* catalogIn(wallet.wallet);
    });
  const reconcileBuild = (publicationId: string): StackCall<void> =>
    Effect.gen(function* () {
      const owner = provider.builderOwner;
      if (!launches || journals === undefined || owner === undefined) return;
      const buildApi =
        accountId !== null
          ? directory.buildApi(accountId, publicationId)
          : envAccount === undefined
            ? undefined
            : installBuildApi(
                {
                  context,
                  credential: envAccount.credential,
                  deploymentId,
                  ...(input.clientFor === undefined ? {} : { clientFor: input.clientFor }),
                },
                publicationId,
              );
      if (buildApi === undefined) return;
      const builder = yield* Effect.tryPromise({
        try: () => makeBuilder({ api: buildApi, journalDirectory: journals, owner }),
        catch: stackFailure,
      });
      // A catalog of its own for this one build, over the assembly's repositories, gone as soon
      // as the build is reconciled.
      yield* onAssembly(
        BoatNativeCatalogLayer.make.pipe(
          Effect.provideService(BoatNativeCatalogTarget, {
            deploymentId,
            builder,
            wallet: { build: publicationId },
          }),
          Effect.flatMap((service) =>
            service.reconcilePublication === undefined
              ? Effect.void
              : Effect.asVoid(service.reconcilePublication(publicationId)),
          ),
        ),
      );
    });
  /** Whether this account ever built here: its journals exist. */
  const hasJournals = Effect.promise(async () =>
    journals === undefined
      ? false
      : access(journals).then(
          () => true,
          () => false,
        ),
  );
  const stack: BoatStack = {
    accountId,
    deploymentId,
    adapter,
    control,
    catalog: () =>
      catalogOf().pipe(
        Effect.mapError(
          (error) => new BoatAccountUnavailable({ message: error.message, cause: error }),
        ),
      ),
    catalogIn: launches && journals !== undefined ? catalogIn : undefined,
    reconcileBuild: launches && journals !== undefined ? reconcileBuild : undefined,
    reconcileAllocations: (page) =>
      runStack(Effect.flatMap(BoatVmReconciler, (vms) => vms.reconcile(page))),
    reconcileConvergence: (page) =>
      runStack(Effect.flatMap(BoatConvergence, (convergence) => convergence.reconcile(page))),
    reconcileResources: (page) =>
      runStack(Effect.flatMap(BoatResources, (resources) => resources.reconcile(page))),
    reconcileCatalog: !launches
      ? undefined
      : () =>
          Effect.gen(function* () {
            // The default account's journals are always read; a stored account's only once it
            // has built here (or its catalog is already in use).
            if (accountId !== null && !catalogUsed && !(yield* hasJournals)) return undefined;
            const service = yield* catalogOf();
            if (service === undefined) return undefined;
            const report = yield* onAssembly(
              service.reconcile({
                limit: 20,
                ...(cursors.catalog === undefined ? {} : { after: cursors.catalog }),
              }),
            );
            cursors.catalog = report.next;
            return report;
          }),
    reapImages: !launches
      ? undefined
      : (policy) =>
          Effect.gen(function* () {
            if (accountId !== null && !catalogUsed && !(yield* hasJournals)) return undefined;
            const service = yield* catalogOf();
            if (service === undefined) return undefined;
            const entries: NativeCatalogSweep["entries"][number][] = [];
            let after: string | undefined;
            for (let page = 0; page < RETENTION_PAGES; page++) {
              const report = yield* onAssembly(
                service.reap({
                  ...policy,
                  limit: RETENTION_PAGE,
                  ...(after === undefined ? {} : { after }),
                }),
              );
              entries.push(...report.entries);
              after = report.next;
              if (after === undefined) break;
            }
            return entries;
          }),
    reach:
      gateway === undefined
        ? undefined
        : () => runStack(Effect.flatMap(BoatResources, (resources) => resources.reach())),
    reopenCarriers:
      gateway === undefined
        ? undefined
        : () => runStack(Effect.flatMap(BoatResources, (resources) => resources.reopenCarriers())),
    verifyBearers: () => runStack(verifyBoatBearers(deploymentId)),
    applyLink: (runId) =>
      runStack(Effect.flatMap(BoatResources, (resources) => resources.apply(runId))),
    cursors,
  };
  return stack;
};
