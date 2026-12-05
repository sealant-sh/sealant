import { BoatKeyProofRepo } from "@sealant/db";
import {
  BoatApiError,
  HttpBoatApi,
  openStoredBoatKey,
  refreshBoatKeyReports,
  sweepBoatKeyProofs,
  type BoatKeyProofClient,
  type BoatKeyRepos,
  type BoatKeyRefreshOutcome,
  type BoatSecret,
} from "@sealant/workspaces";
import { Effect, FiberSet, Layer, Option, type Scope } from "effect";

import { BoatAccounts } from "../accounts/service.js";
import { BoatAssemblyInputs } from "../inputs.js";
import { boatCheckClient, boatClientsFaked, missingCheckClient } from "../shared.js";
import { BoatKeyChecks, type BoatKeyChecksService } from "./service.js";

export const make: Effect.Effect<
  BoatKeyChecksService,
  never,
  BoatAccounts | BoatAssemblyInputs | BoatKeyProofRepo | BoatKeyRepos | Scope.Scope
> = Effect.gen(function* () {
  const { credentialCipher, defaultKey, defaultProvider, directory } = yield* BoatAccounts;
  const input = yield* BoatAssemblyInputs;
  const keyProofs = yield* BoatKeyProofRepo;
  // The checks are Promise code: their reads and writes run on this layer's services and
  // observers, as fibers its scope interrupts when it closes.
  const run = yield* FiberSet.makeRuntimePromise<BoatKeyRepos>();
  const checkClient = boatCheckClient(input);

  /**
   * One pass of the full checks' sweep: whatever an interrupted check, or one whose cleanup Boat
   * refused, still holds in Boat (its VM, its snapshot) is deleted with its account's key.
   */
  const sweepKeyProofs = async (now?: Date) => {
    // Boat's real API only where no client factory is given at all (production).
    const open =
      input.proofClientFor ??
      (boatClientsFaked(input)
        ? () => ({ ok: false, error: missingCheckClient }) as const
        : (credential: BoatSecret, options?: { readonly organization?: string }) =>
            HttpBoatApi.create({
              credential,
              ...(options?.organization === undefined
                ? {}
                : { organization: options.organization }),
            }));
    return sweepBoatKeyProofs({
      proofs: keyProofs,
      run,
      ...(now === undefined ? {} : { now: () => now }),
      // The wallet each check was recorded in, never the account's current one; for one made
      // before sealant recorded wallets, the account's own client, which finds it.
      clientFor: async (account, wallet): Promise<BoatKeyProofClient | undefined> => {
        const key =
          account === "default"
            ? defaultKey
            : await openStoredBoatKey({ run, cipher: credentialCipher }, account);
        if (key === undefined) return undefined;
        const client = open(
          key.credential,
          wallet === null || wallet === undefined ? undefined : { organization: wallet },
        );
        if (!client.ok) return undefined;
        if (wallet !== undefined) return client.value;
        const routed =
          account === "default" ? defaultProvider?.api : (await directory.provider(account))?.api;
        if (routed === undefined) return undefined;
        // Every request about its VM or snapshot finds the wallet they are in. The VM list is
        // per wallet, so the listing of an unfinished check's create is read under every wallet
        // the key lists: an empty list under the active wallet alone is never "no VM". Without
        // the list (no `account.read`), or a wallet not answering, nothing is concluded.
        const credential = key.credential;
        const everyWallet: BoatKeyProofClient["findKeyProof"] = async (marker) => {
          const unlocated = {
            kind: "unknown",
            error: new BoatApiError("discover", null, "object_unlocated"),
          } as const;
          const lister = checkClient(credential);
          if (!lister.ok) return unlocated;
          const listed = await lister.value.orgs().catch(() => undefined);
          if (listed === undefined || !listed.ok) return unlocated;
          const each = await Promise.all(
            listed.value.map(async (org) => {
              const named = open(credential, {
                organization: org.type === "personal" ? "personal" : org.id,
              });
              return named.ok ? named.value.findKeyProof(marker).catch(() => undefined) : undefined;
            }),
          );
          const sandboxes = [];
          for (const answer of each) {
            if (answer === undefined || answer.kind === "unknown") return unlocated;
            sandboxes.push(...answer.sandboxes);
          }
          return { kind: "listed", sandboxes } as const;
        };
        return {
          create: (...args) => routed.create(...args),
          get: (...args) => routed.get(...args),
          execute: (...args) => routed.execute(...args),
          hostControl: (...args) => routed.hostControl(...args),
          saveSnapshot: (...args) => routed.saveSnapshot(...args),
          getSnapshot: (...args) => routed.getSnapshot(...args),
          deleteSnapshot: (...args) => routed.deleteSnapshot(...args),
          deleteSandbox: (...args) => routed.deleteSandbox(...args),
          findKeyProof: everyWallet,
        };
      },
    });
  };
  /**
   * One pass of the key reports: every key whose report is older than a day (or `force`d) is
   * checked against Boat again and its report replaced; Boat not answering keeps the last one.
   */
  const refreshKeyReports = (pass?: {
    readonly force?: readonly string[];
    readonly now?: () => Date;
    readonly everyMs?: number;
  }): Promise<readonly BoatKeyRefreshOutcome[]> =>
    refreshBoatKeyReports(
      {
        run,
        cipher: credentialCipher,
        ...(defaultKey === undefined ? {} : { defaultKey }),
        ...(input.keyClientFor !== undefined
          ? { clientFor: input.keyClientFor }
          : boatClientsFaked(input)
            ? { clientFor: () => ({ ok: false, error: missingCheckClient }) as const }
            : {}),
        ...(pass?.now === undefined ? {} : { now: pass.now }),
        ...(pass?.everyMs === undefined ? {} : { everyMs: pass.everyMs }),
      },
      pass?.force === undefined ? {} : { force: pass.force },
    );
  return { sweepKeyProofs, refreshKeyReports };
});

/** Over the worker's settings, inputs, database and the full checks' repository. */
export const layer: Layer.Layer<
  BoatKeyChecks,
  never,
  BoatAccounts | BoatAssemblyInputs | BoatKeyProofRepo | BoatKeyRepos
> = Layer.effect(BoatKeyChecks, Effect.map(make, Option.some));
