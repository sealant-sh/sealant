import { join } from "node:path";

import type { BoatInstallRepo } from "@sealant/db";
import {
  BoatAccountDirectory,
  boatProviderFromEnv,
  installBoatApi,
  installWalletApi,
  readBoatInstallNames,
  type BoatAccountId,
  type BoatAccountRepos,
  type BoatApi,
} from "@sealant/workspaces";
import { captureServices } from "@sealant/workspaces";
import { Effect, Option, type Scope } from "effect";

import { WorkerCredentialCipher } from "../../../settings/service.js";
import {
  BoatAssemblyError,
  boatGatewayHost,
  packagedSnapshotBuilder,
  type BoatAssemblyInput,
} from "../shared.js";
import type { BoatAccountsService } from "./service.js";

/**
 * The worker's Boat settings, resolved at start, or none where Boat is off for it: no Boat key, no
 * state directory and no resource gateway. Every account's owners and image catalogs are built
 * from them ({@link BoatAccountOwners}, {@link BoatImageCatalogs}).
 *
 * The install's own account exists where the worker has the env key. Its names (deployment label,
 * builder owner) are the operator's settings where set, else the ones the install keeps in its
 * database (`readBoatInstallNames`), which the API reads too.
 */
export const makeBoatAccounts = (
  input: BoatAssemblyInput,
): Effect.Effect<
  Option.Option<BoatAccountsService>,
  BoatAssemblyError,
  WorkerCredentialCipher | BoatInstallRepo | BoatAccountRepos | Scope.Scope
> =>
  Effect.gen(function* () {
    const { env } = input;
    // The repositories the account directory reads, and its Promise clients' wallet routing.
    const repos = yield* captureServices<BoatAccountRepos>();
    const envAccount = yield* boatProviderFromEnv(env).pipe(
      Effect.mapError((cause) => new BoatAssemblyError({ message: cause.message, cause })),
    );
    const gateway = yield* Effect.try({
      try: () => boatGatewayHost(env, input.docker),
      catch: (cause) =>
        new BoatAssemblyError({
          message: cause instanceof Error ? cause.message : "Boat's gateway settings are refused.",
          cause,
        }),
    });
    // Boat serves launches where its state directory is set, the way MicroVM does where its build
    // role is: the worker's env schema then holds the cipher beside it.
    const stateDirectory = env.SEALANT_BOAT_STATE_DIRECTORY;
    const launches = stateDirectory !== undefined;
    if (envAccount === undefined && !launches && gateway === undefined) return Option.none();
    const credentialCipher = Option.getOrUndefined(yield* WorkerCredentialCipher);
    if (credentialCipher === undefined)
      return yield* new BoatAssemblyError({
        message: "Boat reconciliation configuration is incomplete.",
      });
    const allocationsOnly = gateway === undefined && !launches;
    const names =
      envAccount === undefined
        ? undefined
        : yield* readBoatInstallNames({
            deploymentId: envAccount.deploymentId,
            builderOwner: env.SEALANT_BOAT_BUILDER_OWNER,
            withBuilder: launches,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new BoatAssemblyError({
                  message: "The install's Boat names could not be read.",
                  cause,
                }),
            ),
          );

    // The install's own key names the wallet `boat_install` holds for it on every request; none
    // until the resolve pass has found it.
    const defaultProvider =
      envAccount === undefined || names === undefined
        ? undefined
        : {
            deploymentId: names.deploymentId,
            api: installBoatApi({
              context: repos,
              credential: envAccount.credential,
              deploymentId: names.deploymentId,
              ...(input.clientFor === undefined ? {} : { clientFor: input.clientFor }),
            }),
            builderOwner: names.builderOwner,
          };
    // The install's own key, for its report's check and its full checks' sweep.
    const defaultKey =
      envAccount === undefined
        ? undefined
        : {
            credential: envAccount.credential,
            organization: envAccount.organization,
            ...(names === undefined ? {} : { deploymentId: names.deploymentId }),
          };
    const directory = new BoatAccountDirectory({
      context: repos,
      cipher: credentialCipher,
      ...(defaultProvider === undefined ? {} : { defaultAccount: defaultProvider }),
      ...(input.clientFor === undefined ? {} : { clientFor: input.clientFor }),
      ...(input.revisionCheckMs === undefined ? {} : { revisionCheckMs: input.revisionCheckMs }),
    });
    /** A client for an account's key that names `wallet` on every request (null: none). */
    const walletClient = (accountId: BoatAccountId, wallet: string | null): BoatApi | undefined => {
      if (accountId !== null) return directory.walletApi(accountId, wallet);
      if (envAccount === undefined) return undefined;
      const opened = installWalletApi({
        credential: envAccount.credential,
        ...(input.clientFor === undefined ? {} : { clientFor: input.clientFor }),
        organization: wallet,
      });
      return opened.ok ? opened.value : undefined;
    };
    /** Where an account's build journals live: the default account's where they always were. */
    const journalDirectory = (accountId: BoatAccountId) =>
      stateDirectory === undefined
        ? undefined
        : accountId === null
          ? join(stateDirectory, "native-builds")
          : join(stateDirectory, "boat-accounts", accountId, "native-builds");
    return Option.some({
      envAccount,
      gateway,
      stateDirectory,
      launches,
      allocationsOnly,
      credentialCipher,
      defaultProvider,
      defaultKey,
      directory,
      walletClient,
      makeBuilder: input.snapshotBuilder ?? packagedSnapshotBuilder(),
      journalDirectory,
    });
  });
