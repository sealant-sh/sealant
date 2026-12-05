/**
 * One account's stack on this worker: what the assembly asks of the account's owners and catalogs,
 * each call run on them through the maps, which build them on first use and release them when
 * idle. It holds no built service itself, so an account released while idle is simply built again.
 */
import { access } from "node:fs/promises";

import type { BoatCreateWallet } from "@sealant/db";
import {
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
import { accountOwners, imageCatalog, type AssemblyContext, type RunAssembly } from "./owners.js";
import {
  RETENTION_PAGE,
  RETENTION_PAGES,
  accountKey,
  catalogKey,
  catalogUnavailable,
  type AssemblyServices,
  type BoatAssemblyInput,
  type BoatStack,
  type StackServices,
} from "./shared.js";

/** What one account's stack is built from. */
export interface StackDeps {
  readonly accounts: BoatAccountsService;
  readonly input: BoatAssemblyInput;
  readonly runAssembly: RunAssembly;
  /**
   * The assembly's services, for an effect handed back to Effect code that runs without them (the
   * control material the workspace assembly yields).
   */
  readonly context: Context.Context<AssemblyContext>;
  /** The live control channel for the adapter's credential files, on the worker's runtime. */
  readonly control: ControlChannel;
  /** The wallet an account creates in now (the install's own key's: `null`). */
  readonly createWallet: (accountId: BoatAccountId) => Promise<BoatCreateWallet>;
}

export const makeStack = (deps: StackDeps, provider: BoatAccountProvider): BoatStack => {
  const { runAssembly, context, createWallet, input } = deps;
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
  /**
   * Runs one call on the account's owners, from the keyed map, beside the assembly's services: the
   * adapter's effects yield the assembly's repositories (`BoatRunRepo`, the capture drains, the
   * runtime instances) beside the owners (`BoatAdapterServices`).
   */
  const runStack = <A, E>(
    effect: Effect.Effect<A, E, StackServices | AssemblyServices>,
    options?: { readonly signal?: AbortSignal | undefined },
  ) => runAssembly(Effect.provide(effect, accountOwners(key)), options);
  if (allocationsOnly) {
    const stack: BoatStack = {
      accountId,
      deploymentId,
      adapter: undefined,
      control: undefined,
      catalog: async () => undefined,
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
    run: runStack,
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
          Effect.fail(new BoatControlError("unavailable")),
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
      markConsumer: (consumer, publicationId, state) =>
        on((catalog) => catalog.markConsumer(consumer, publicationId, state)).pipe(
          Effect.catchTag("BoatOwnersUnavailable", (error) => Effect.die(error)),
        ),
      release: (consumer, publicationId) =>
        on((catalog) => catalog.release(consumer, publicationId)).pipe(
          Effect.catchTag("BoatOwnersUnavailable", (error) => Effect.die(error)),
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
  const catalogIn = async (wallet: string | null) => {
    await runAssembly(Effect.provide(Effect.void, imageCatalog(catalogKey(accountId, wallet))));
    catalogUsed = true;
    return catalogOn(wallet);
  };
  const catalogOf = async () => {
    if (!launches || journals === undefined || provider.builderOwner === undefined)
      return undefined;
    const wallet = await createWallet(accountId);
    return wallet.kind === "unresolved" ? undefined : catalogIn(wallet.wallet);
  };
  const reconcileBuild = async (publicationId: string) => {
    const owner = provider.builderOwner;
    if (!launches || journals === undefined || owner === undefined) return;
    const buildApi =
      accountId !== null
        ? directory.buildApi(accountId, publicationId)
        : envAccount === undefined
          ? undefined
          : installBuildApi(
              {
                run: runAssembly,
                credential: envAccount.credential,
                deploymentId,
                ...(input.clientFor === undefined ? {} : { clientFor: input.clientFor }),
              },
              publicationId,
            );
    if (buildApi === undefined) return;
    const builder = await makeBuilder({ api: buildApi, journalDirectory: journals, owner });
    // A catalog of its own for this one build, over the assembly's repositories, gone as soon as
    // the build is reconciled.
    await runAssembly(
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
  };
  /** Whether this account ever built here: its journals exist. */
  const hasJournals = async () =>
    journals !== undefined &&
    (await access(journals).then(
      () => true,
      () => false,
    ));
  const stack: BoatStack = {
    accountId,
    deploymentId,
    adapter,
    control,
    catalog: catalogOf,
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
      : async () => {
          // The default account's journals are always read; a stored account's only once it
          // has built here (or its catalog is already in use).
          if (accountId !== null && !catalogUsed && !(await hasJournals())) return undefined;
          const service = await catalogOf();
          if (service === undefined) return undefined;
          const report = await runAssembly(
            service.reconcile({
              limit: 20,
              ...(cursors.catalog === undefined ? {} : { after: cursors.catalog }),
            }),
          );
          cursors.catalog = report.next;
          return report;
        },
    reapImages: !launches
      ? undefined
      : async (policy) => {
          if (accountId !== null && !catalogUsed && !(await hasJournals())) return undefined;
          const service = await catalogOf();
          if (service === undefined) return undefined;
          const entries: NativeCatalogSweep["entries"][number][] = [];
          let after: string | undefined;
          for (let page = 0; page < RETENTION_PAGES; page++) {
            const report = await runAssembly(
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
        },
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
