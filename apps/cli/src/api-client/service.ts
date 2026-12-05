import { Context, Effect } from "effect";

import { CliFailure } from "../errors.js";
import {
  type ConnectedAccountProvider,
  type ConnectedAccountSummary,
  type ProfileCredentialBinding,
  type ProfileSummary,
} from "../schemas.js";

/*
 * Control-plane REST client. Same trust model as the web server proxy: the caller supplies
 * `ownerUserId` and the API trusts it inside the deployment's trust boundary. Plain fetch + zod,
 * mirroring apps/web's CoreApiClient. No endpoint ever returns secret material.
 */

export interface ApiSettings {
  readonly apiUrl: string;
  readonly ownerUserId: string;
}

export interface ControlPlaneClient {
  readonly createConnectedAccount: (
    settings: ApiSettings,
    input: {
      readonly provider: ConnectedAccountProvider;
      readonly name: string | undefined;
      readonly secret: string;
    },
  ) => Effect.Effect<ConnectedAccountSummary, CliFailure>;
  readonly listConnectedAccounts: (
    settings: ApiSettings,
  ) => Effect.Effect<ReadonlyArray<ConnectedAccountSummary>, CliFailure>;
  readonly removeConnectedAccount: (
    settings: ApiSettings,
    connectedAccountId: string,
  ) => Effect.Effect<ConnectedAccountSummary, CliFailure>;
  readonly listProfiles: (
    settings: ApiSettings,
  ) => Effect.Effect<ReadonlyArray<ProfileSummary>, CliFailure>;
  readonly listProfileCredentialBindings: (
    settings: ApiSettings,
    profileId: string,
  ) => Effect.Effect<ReadonlyArray<ProfileCredentialBinding>, CliFailure>;
  readonly setProfileCredentialBinding: (
    settings: ApiSettings,
    input: {
      readonly profileId: string;
      readonly provider: ConnectedAccountProvider;
      readonly connectedAccountId: string | null;
    },
  ) => Effect.Effect<ReadonlyArray<ProfileCredentialBinding>, CliFailure>;
}

export class ControlPlaneClientService extends Context.Service<
  ControlPlaneClientService,
  ControlPlaneClient
>()("@sealant/cli/api-client/ControlPlaneClientService") {}

/** Narrow resolved settings down to what the API client needs. */
export const toApiSettings = (settings: {
  readonly apiUrl: { readonly value: string };
  readonly ownerUserId: { readonly value: string };
}): ApiSettings => ({
  apiUrl: settings.apiUrl.value,
  ownerUserId: settings.ownerUserId.value,
});
