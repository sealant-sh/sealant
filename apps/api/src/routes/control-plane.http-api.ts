import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { AccessTokensHandlersLive } from "./access-tokens/access-tokens.http-api.js";
import { BoatAccountsHandlersLive } from "./boat-accounts/boat-accounts.http-api.js";
import { ConnectedAccountsHandlersLive } from "./connected-accounts/connected-accounts.http-api.js";
import { GitHubHandlersLive } from "./github/github.http-api.js";
import { InferenceHandlersLive } from "./inference/inference.http-api.js";
import { PackagesHandlersLive } from "./packages/packages.http-api.js";
import { ProfilesHandlersLive } from "./profiles/profiles.http-api.js";
import { RegistriesHandlersLive } from "./registries/registries.http-api.js";
import { RequestBudgetLive } from "./request-budget.js";
import { RequestRefusalLive } from "./request-refusal.js";
import { ResourceDomainsHandlersLive } from "./resource-domains/resource-domains.http-api.js";
import { ResourceInstancesHandlersLive } from "./resource-domains/resource-instances.http-api.js";
import { RunsHandlersLive } from "./runs/runs.http-api.js";
import { SessionsHandlersLive } from "./sessions/sessions.http-api.js";
import { SshKeysHandlersLive } from "./ssh-keys/ssh-keys.http-api.js";
import { SystemHandlersLive } from "./system/system.http-api.js";
import { UsersHandlersLive } from "./users/users.http-api.js";
import { WorkspacesHandlersLive } from "./workspaces/workspaces.http-api.js";

const ControlPlaneHandlersLive = Layer.mergeAll(
  SystemHandlersLive,
  PackagesHandlersLive,
  WorkspacesHandlersLive,
  SshKeysHandlersLive,
  ConnectedAccountsHandlersLive,
  ProfilesHandlersLive,
  InferenceHandlersLive,
  RunsHandlersLive,
  SessionsHandlersLive,
  AccessTokensHandlersLive,
  RegistriesHandlersLive,
  GitHubHandlersLive,
  UsersHandlersLive,
  BoatAccountsHandlersLive,
  ResourceDomainsHandlersLive,
  ResourceInstancesHandlersLive,
);

/**
 * The contract-first control-plane API, its handlers registered and `/openapi.json` served. It
 * provides no service and fails to build with no error; its handlers' request services (every
 * repository and capability they yield) stay open for the server's one `provideRequest`.
 */
export const ControlPlaneHttpApiLayer = Layer.satisfiesErrorType<never>()(
  Layer.satisfiesSuccessType<never>()(
    HttpApiBuilder.layer(ControlPlaneAPI, { openapiPath: "/openapi.json" }).pipe(
      Layer.provide(ControlPlaneHandlersLive),
      Layer.provide(RequestRefusalLive),
      Layer.provide(RequestBudgetLive),
    ),
  ),
);
