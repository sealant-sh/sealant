import {
  BoatObjectWalletRepo,
  BoatWalletRepo,
  NativePublicationRepo,
  type BoatWalletOwner,
  type BoatWalletResolution,
} from "@sealant/db";
import {
  HttpBoatApi,
  boatSandboxIdSchema,
  boatSnapshotNameSchema,
  checkBoatKey,
  openStoredBoatKey,
  type BoatAccountId,
  type BoatApi,
  type BoatSecret,
} from "@sealant/workspaces";
import { captureServices } from "@sealant/workspaces";
import { Cause, Deferred, Effect, Layer, Option, Result, Schema, type Scope } from "effect";

import { BoatAccounts } from "../accounts/service.js";
import { BoatAssemblyInputs } from "../inputs.js";
import type { AssemblyContext } from "../owners.js";
import { boatCheckClient, pooled, stackFailure, type StackCall } from "../shared.js";
import { BoatStacks } from "../stacks/service.js";
import { BoatWalletResolver, type BoatWalletResolverService } from "./service.js";

/** Boat's own reads (a Promise client), their failure as the pass's. */
const boat = <A>(read: () => Promise<A>): StackCall<A> =>
  Effect.tryPromise({ try: read, catch: stackFailure });

export const make: Effect.Effect<
  BoatWalletResolverService,
  never,
  BoatAccounts | BoatAssemblyInputs | BoatStacks | AssemblyContext | Scope.Scope
> = Effect.gen(function* () {
  const { envAccount, launches, credentialCipher, directory } = yield* BoatAccounts;
  const input = yield* BoatAssemblyInputs;
  const stacks = yield* BoatStacks;
  const { fallback } = stacks;
  const context = yield* captureServices<AssemblyContext>();
  /** One read or write on the assembly's repositories. */
  const onAssembly = <A, E>(effect: Effect.Effect<A, E, AssemblyContext>): StackCall<A> =>
    effect.pipe(Effect.provideContext(context), Effect.mapError(stackFailure));
  const checkClient = boatCheckClient(input);

  /** Every owner of Boat objects here: the install's own key, and each stored account. */
  const owners = Effect.gen(function* () {
    const accounts = yield* directory.list().pipe(Effect.mapError(stackFailure));
    return [
      ...(fallback === undefined
        ? []
        : [
            {
              accountId: null,
              owner: { install: { deploymentId: fallback.deploymentId } } as BoatWalletOwner,
            },
          ]),
      ...accounts.map((account) => ({
        accountId: account.id as BoatAccountId,
        owner: { accountId: account.id } as BoatWalletOwner,
      })),
    ];
  });

  /**
   * One pass over the saved images recorded in a wallet other than the one their account creates
   * in now (it was pointed at another wallet since they were made): each is removed through the
   * catalog whose builder names the wallet it was made in, by the recorded removal that retention
   * uses. A launch never uses one (it builds in the account's wallet); this frees its slot.
   */
  const removeImagesElsewhere = () =>
    Effect.gen(function* () {
      const report: { accountId: string; removed: number; pending: number }[] = [];
      for (const { accountId, owner } of yield* owners) {
        const outcome = yield* Effect.gen(function* () {
          // Builds not finished in a wallet the account no longer names (a change of wallet, or
          // of the install's setting, then a restart mid-build): each reconciled under its own
          // wallet.
          const builds = yield* onAssembly(
            Effect.flatMap(BoatWalletRepo, (repo) => repo.buildsElsewhere(owner)),
          );
          if (builds.length > 0) {
            const stack = yield* stacks.stackOf(accountId);
            for (const unfinished of builds)
              yield* Effect.gen(function* () {
                if (stack?.catalogIn === undefined) return;
                const service = yield* stack.catalogIn(unfinished.wallet);
                if (service.reconcilePublication !== undefined)
                  yield* onAssembly(service.reconcilePublication(unfinished.publicationId));
              }).pipe(Effect.ignore);
          }
          const elsewhere = yield* onAssembly(
            Effect.flatMap(BoatWalletRepo, (repo) => repo.imagesElsewhere(owner)),
          );
          if (elsewhere.length === 0) return undefined;
          const stack = yield* stacks.stackOf(accountId);
          if (stack?.catalogIn === undefined) return { removed: 0, pending: elsewhere.length };
          let removed = 0;
          let pending = 0;
          for (const image of elsewhere) {
            const record = yield* onAssembly(
              Effect.flatMap(NativePublicationRepo, (catalog) => catalog.get(image.publicationId)),
            );
            if (record === undefined) continue;
            const service = yield* stack.catalogIn(image.wallet);
            const withdrawn = yield* onAssembly(Effect.result(service.withdraw(record.ownership)));
            if (Result.isFailure(withdrawn)) pending += 1;
            else removed += 1;
          }
          return { removed, pending };
        }).pipe(Effect.orElseSucceed(() => ({ removed: 0, pending: 1 })));
        if (outcome !== undefined) report.push({ accountId: accountId ?? "default", ...outcome });
      }
      return report;
    });

  /** A check client for a key; probes name each wallet explicitly, with a bounded wait. */
  const probeClient = (credential: BoatSecret, wallet: string | null) =>
    (
      input.clientFor ??
      ((key, options) => HttpBoatApi.create({ credential: key, timeoutMs: 10_000, ...options }))
    )(credential, wallet === null ? undefined : { organization: wallet });
  type Seen = "found" | "absent" | "unanswered";
  /**
   * Where something is: the one wallet that has it, every wallet that does (Boat reads a VM or a
   * saved snapshot by id whichever wallet is named), nowhere (every wallet said so), or unknown.
   */
  const locate = async (
    wallets: readonly string[],
    read: (api: BoatApi) => Promise<Seen>,
    credential: BoatSecret,
  ): Promise<{ readonly in: string } | { readonly several: true } | "nowhere" | "unanswered"> => {
    const seen = await Promise.all(
      wallets.map(async (wallet) => {
        const api = probeClient(credential, wallet);
        return [
          wallet,
          api.ok ? await read(api.value).catch((): Seen => "unanswered") : "unanswered",
        ] as const;
      }),
    );
    const found = seen.filter(([, each]) => each === "found");
    if (found.length === 1 && found[0] !== undefined) return { in: found[0][0] };
    if (found.length > 1) return { several: true };
    return seen.every(([, each]) => each === "absent") ? "nowhere" : "unanswered";
  };

  /**
   * One pass over every owner sealant has not pinned (accounts connected before sealant pinned them,
   * the install's own key without a setting) and every object whose wallet sealant does not know.
   * An owner not pinned is pinned at once: to the install's setting, to an organization key's only
   * wallet, or to the wallet a personal key bills now (which needs `account.read`). The pin is for
   * what it makes from then on and waits for nothing it made before.
   *
   * Each object of unknown wallet is then read by id under every wallet the key can bill, naming
   * each. Boat answers a personal key's read by id whichever wallet is named (observed 2026-11-13),
   * so the read shows whether Boat has it, not where:
   * - found under exactly one wallet: that is recorded;
   * - found under several: a saved image is recorded in the wallet the owner creates in now, and
   *   is from then on an image like any other there (a launch finds it if its recipe matches;
   *   retention removes it when nothing uses it); a VM or a full check is left unknown, since the
   *   VM list, which is per wallet, is what places it, and every request by id about it works;
   * - found under none of a complete list: a saved image is recorded removed (Boat's answer proves
   *   it gone); a run's VM and a full check are left to their own reads, which now take that 404
   *   as Boat's word;
   * - Boat not answering, or no list (no `account.read`): only that object waits for the next pass.
   * Under a complete list, what an earlier build recorded unreachable is looked at again the same
   * way: an image found is placed, one gone is recorded removed; a run whose VM Boat had reported is
   * recorded not found; a build becomes unknown, for its own catalog to look for.
   * An image build is reconciled by a catalog of its own whose builder does the same. Then the
   * install's setting is applied, if it changed.
   */
  const resolveWallets = () =>
    Effect.gen(function* () {
      const report: { accountId: string; outcome: string }[] = [];
      const targets: {
        readonly accountId: BoatAccountId;
        readonly owner: BoatWalletOwner;
        readonly deploymentId: string;
        readonly credential: StackCall<BoatSecret | undefined>;
        readonly desired: string | undefined;
      }[] = [
        ...(fallback === undefined || envAccount === undefined
          ? []
          : [
              {
                accountId: null,
                owner: { install: { deploymentId: fallback.deploymentId } },
                deploymentId: fallback.deploymentId,
                credential: Effect.succeed(envAccount.credential),
                desired: envAccount.organization,
              },
            ]),
        ...(yield* directory.listUnresolved().pipe(Effect.mapError(stackFailure))).map(
          (account) => ({
            accountId: account.id,
            owner: { accountId: account.id },
            deploymentId: account.deploymentId,
            credential: onAssembly(openStoredBoatKey(credentialCipher, account.id)).pipe(
              Effect.map((opened) => opened?.credential),
            ),
            desired: undefined,
          }),
        ),
      ];
      const resolve = (owner: BoatWalletOwner, resolution: BoatWalletResolution) =>
        onAssembly(
          Effect.flatMap(BoatWalletRepo, (repo) => repo.resolveWallets(owner, resolution)),
        );
      const nothing = { runs: [], images: [], proofs: [] } as const;
      for (const target of targets) {
        const outcome = yield* Effect.gen(function* () {
          let current = yield* stacks.createWallet(target.accountId);
          // The install's setting names its wallet whatever the key can show.
          if (current.kind === "unresolved" && target.desired !== undefined) {
            yield* resolve(target.owner, {
              ...nothing,
              pin: { organization: target.desired, keyKind: null },
            });
            current = { kind: "known", wallet: target.desired };
          }
          const unknownObjects = onAssembly(
            Effect.flatMap(BoatObjectWalletRepo, (repo) => repo.unknownObjects(target.owner)),
          );
          let unknown = yield* unknownObjects;
          if (
            current.kind === "known" &&
            unknown.liveRuns.length === 0 &&
            unknown.images.length === 0 &&
            unknown.builds.length === 0 &&
            unknown.proofs.length === 0 &&
            unknown.relook.images.length === 0 &&
            unknown.relook.builds.length === 0 &&
            unknown.relook.runs.length === 0
          )
            return "resolved" as const;
          // Each build, by a catalog of its own; one failing leaves only that build for the next pass.
          if (unknown.builds.length > 0) {
            const stack = yield* stacks
              .stackOf(target.accountId)
              .pipe(Effect.orElseSucceed(() => undefined));
            const reconcileBuild = stack?.reconcileBuild;
            if (reconcileBuild !== undefined)
              for (const publicationId of unknown.builds)
                yield* reconcileBuild(publicationId).pipe(Effect.ignore);
            // A build finished just now is a saved image to place in this same pass.
            unknown = yield* unknownObjects;
          }
          const credential = yield* target.credential;
          if (credential === undefined) return "unavailable" as const;
          const client = checkClient(credential);
          if (!client.ok) return "unavailable" as const;
          const check = yield* Effect.promise(() =>
            checkBoatKey(client.value, { organization: null }).catch(() => undefined),
          );
          if (check?.kind !== "checked") return "unavailable" as const;
          const observed = check.report;
          const keyKind = observed.keyKind.observed ? observed.keyKind.kind : null;
          if (keyKind === "organization")
            return yield* resolve(target.owner, {
              runs: unknown.liveRuns.map((run) => ({ runId: run.runId, wallet: null })),
              images: unknown.images.map((image) => ({
                publicationId: image.publicationId,
                wallet: null,
              })),
              proofs: unknown.proofs.map((proof) => ({ id: proof.id, wallet: null })),
              pin: { organization: null, keyKind: "organization" },
            });
          const billed = !observed.wallet.observed
            ? undefined
            : observed.wallet.kind === "personal"
              ? "personal"
              : observed.wallet.organizationId;
          // Pinned now, before anything is looked for: nothing it made before waits on the pin.
          if (current.kind === "unresolved") {
            if (billed === undefined) return "unavailable" as const;
            yield* resolve(target.owner, { ...nothing, pin: { organization: billed, keyKind } });
          }
          // Where the owner creates now: where an image found under several wallets is placed.
          const pinned = current.kind === "known" ? current.wallet : (billed ?? null);
          const wallets =
            observed.wallets?.observed === true
              ? observed.wallets.choices.map((choice) => choice.id)
              : undefined;
          // Without the list, sealant looks where it can, and a miss there proves nothing.
          const complete = wallets !== undefined;
          const searched = wallets ?? [
            ...new Set([billed, target.desired, "personal"].filter((each) => each !== undefined)),
          ];
          const runs = yield* boat(() =>
            pooled(
              unknown.liveRuns.map((run) => async () => {
                // A create whose VM is not on record is found by its run's own convergence.
                if (run.sandboxId === null) return undefined;
                const id = Schema.decodeUnknownResult(boatSandboxIdSchema)(run.sandboxId);
                if (Result.isFailure(id)) return undefined;
                const found = await locate(
                  searched,
                  async (api) => {
                    const read = await api.get(id.success);
                    if (read.ok)
                      return read.value.labels?.["sealant-deployment"] === target.deploymentId
                        ? "found"
                        : "absent";
                    return read.error.status === 404 ? "absent" : "unanswered";
                  },
                  credential,
                );
                // Found nowhere: its own read (presence, a stop) takes Boat's 404 as its word.
                return typeof found === "object" && "in" in found
                  ? { runId: run.runId, wallet: found.in }
                  : undefined;
              }),
            ),
          );
          /** An image, read by name under every wallet: placed, gone, or left for the next pass. */
          const placeImage = async (image: {
            readonly publicationId: string;
            readonly name: string;
          }) => {
            const name = Schema.decodeUnknownResult(boatSnapshotNameSchema)(image.name);
            if (Result.isFailure(name)) return undefined;
            const found = await locate(
              searched,
              async (api) => {
                const read = await api.getSnapshot(name.success);
                return read.ok ? "found" : read.error.status === 404 ? "absent" : "unanswered";
              },
              credential,
            );
            return typeof found === "object"
              ? { publicationId: image.publicationId, wallet: "in" in found ? found.in : pinned }
              : found === "nowhere" && complete
                ? { publicationId: image.publicationId, gone: true as const }
                : undefined;
          };
          const images = yield* boat(() =>
            pooled(unknown.images.map((image) => () => placeImage(image))),
          );
          // What an earlier build recorded unreachable, only under a complete list.
          const relookImages = complete
            ? yield* boat(() =>
                pooled(unknown.relook.images.map((image) => () => placeImage(image))),
              )
            : [];
          const relookRuns = complete
            ? yield* boat(() =>
                pooled(
                  unknown.relook.runs.map((run) => async () => {
                    const id = Schema.decodeUnknownResult(boatSandboxIdSchema)(run.sandboxId);
                    if (Result.isFailure(id)) return undefined;
                    const found = await locate(
                      searched,
                      async (api) => {
                        const read = await api.get(id.success);
                        return read.ok
                          ? "found"
                          : read.error.status === 404
                            ? "absent"
                            : "unanswered";
                      },
                      credential,
                    );
                    // Found, the VM is still there: it stays reported unreachable.
                    return found === "nowhere"
                      ? { runId: run.runId, gone: true as const }
                      : undefined;
                  }),
                ),
              )
            : [];
          const proofs = yield* boat(() =>
            pooled(
              unknown.proofs.map((proof) => async () => {
                const found = await locate(
                  searched,
                  async (api): Promise<Seen> => {
                    const vm = Schema.decodeUnknownResult(boatSandboxIdSchema)(proof.sandboxId);
                    const snapshot = Schema.decodeUnknownResult(boatSnapshotNameSchema)(
                      proof.snapshotName,
                    );
                    const reads: Seen[] = [];
                    if (Result.isSuccess(vm)) {
                      const read = await api.get(vm.success);
                      reads.push(
                        read.ok ? "found" : read.error.status === 404 ? "absent" : "unanswered",
                      );
                    }
                    if (Result.isSuccess(snapshot)) {
                      const read = await api.getSnapshot(snapshot.success);
                      reads.push(
                        read.ok ? "found" : read.error.status === 404 ? "absent" : "unanswered",
                      );
                    }
                    return reads.includes("found")
                      ? "found"
                      : reads.includes("unanswered")
                        ? "unanswered"
                        : "absent";
                  },
                  credential,
                );
                // Found under several, or nowhere: the check's sweep reads it by id with the account's
                // locating client, which takes a 404 under every wallet as Boat's word.
                return typeof found === "object" && "in" in found
                  ? { id: proof.id, wallet: found.in }
                  : undefined;
              }),
            ),
          );
          yield* resolve(target.owner, {
            runs: [...runs, ...relookRuns].filter((each) => each !== undefined),
            images: [...images, ...relookImages].filter((each) => each !== undefined),
            proofs: proofs.filter((each) => each !== undefined),
            ...(complete ? { builds: unknown.relook.builds } : {}),
          });
          return current.kind === "unresolved" ? ("pinned" as const) : ("recorded" as const);
        }).pipe(Effect.orElseSucceed(() => "unavailable" as const));
        if (outcome === "pinned" && target.accountId !== null) directory.forget(target.accountId);
        if (outcome !== "resolved")
          report.push({ accountId: target.accountId ?? "default", outcome });
      }
      // The install's setting, if it names another wallet than the one applied: what the install makes
      // from then on is made there; nothing it made before waits.
      const desired = envAccount?.organization;
      if (desired !== undefined && fallback !== undefined) {
        const applied = yield* onAssembly(
          Effect.flatMap(BoatWalletRepo, (repo) => repo.installWallet()),
        );
        if (applied?.organization != null && applied.organization !== desired) {
          const expected = applied.organization;
          const changed = yield* onAssembly(
            Effect.flatMap(BoatWalletRepo, (repo) =>
              repo.changeOrganization(
                { install: { deploymentId: fallback.deploymentId } },
                { organization: desired, expected },
              ),
            ),
          ).pipe(Effect.orElseSucceed(() => undefined));
          report.push({
            accountId: "default",
            outcome: `setting-${changed?.kind ?? "unavailable"}`,
          });
        }
      }
      return report;
    });

  // At start, where unpinned owners' things are, then the install's own catalog in the wallet it
  // makes things in (none while its key is not pinned): in the background, so a Boat that does not
  // answer delays nothing. The sweep tick goes on from there.
  const started = yield* Deferred.make<void>();
  yield* resolveWallets().pipe(
    Effect.andThen(fallback === undefined ? Effect.void : Effect.asVoid(fallback.catalog())),
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logWarning("Boat's wallet pass at start did not finish", cause),
    ),
    Effect.ignore,
    Effect.ensuring(Deferred.succeed(started, undefined)),
    Effect.forkScoped,
  );
  return {
    resolveWallets,
    startup: Deferred.await(started),
    removeImagesElsewhere: launches ? removeImagesElsewhere : undefined,
  };
});

/** Over the worker's settings, inputs, stacks and repositories. */
export const layer: Layer.Layer<
  BoatWalletResolver,
  never,
  BoatAccounts | BoatAssemblyInputs | BoatStacks | AssemblyContext
> = Layer.effect(BoatWalletResolver, Effect.map(make, Option.some));
