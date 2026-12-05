import type { CredentialCipherService } from "@sealant/credentials";
import type {
  BoatAccountDirectory,
  BoatAccountId,
  BoatApi,
  BoatEnvAccount,
  BoatGatewayHost,
  BoatSecret,
} from "@sealant/workspaces";
import { Context } from "effect";

import type { BoatSnapshotBuilderFactory } from "../shared.js";

/**
 * The worker's Boat settings, resolved at start. Every account's owners and image catalogs are
 * built from them, and every piece of the worker's Boat reads them.
 *
 * The install's own account exists where the worker has the env key. Its names (deployment label,
 * builder owner) are the operator's settings where set, else the ones the install keeps in its
 * database (`readBoatInstallNames`), which the API reads too.
 */
export interface BoatAccountsService {
  /** The install's own key from the worker's environment, where it has one. */
  readonly envAccount: BoatEnvAccount | undefined;
  /** The resource gateway on this worker's Docker host, where it has one. */
  readonly gateway: BoatGatewayHost | undefined;
  /** Where build journals live: set where this worker serves Boat launches. */
  readonly stateDirectory: string | undefined;
  /** Whether this worker launches Boat workspaces. */
  readonly launches: boolean;
  /** With the Boat key alone: the worker resolves its runs' creates and nothing else. */
  readonly allocationsOnly: boolean;
  readonly credentialCipher: CredentialCipherService;
  /** The install's own account, on its names; none until the worker has the env key. */
  readonly defaultProvider:
    | {
        readonly deploymentId: string;
        readonly api: BoatApi;
        readonly builderOwner: string | undefined;
      }
    | undefined;
  /** The install's own key, for its report's check and its full checks' sweep. */
  readonly defaultKey:
    | {
        readonly credential: BoatSecret;
        readonly organization: string | undefined;
        readonly deploymentId?: string;
      }
    | undefined;
  readonly directory: BoatAccountDirectory;
  /** A client for an account's key that names `wallet` on every request (null: none). */
  readonly walletClient: (accountId: BoatAccountId, wallet: string | null) => BoatApi | undefined;
  readonly makeBuilder: BoatSnapshotBuilderFactory;
  /** Where an account's build journals live: the default account's where they always were. */
  readonly journalDirectory: (accountId: BoatAccountId) => string | undefined;
}

/** Provided only where Boat is on for this worker: no key, no state directory and no gateway is off. */
export class BoatAccounts extends Context.Service<BoatAccounts, BoatAccountsService>()(
  "@sealant/worker/workers/boat/accounts/BoatAccounts",
) {}
