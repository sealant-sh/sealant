import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { AccessTokensHandlers } from "./access-tokens/access-tokens.http-api.js";
import { BoatAccountsHandlers } from "./boat-accounts/boat-accounts.http-api.js";
import { ConnectedAccountsHandlers } from "./connected-accounts/connected-accounts.http-api.js";
import { GitHubHandlers } from "./github/github.http-api.js";
import { InferenceHandlers } from "./inference/inference.http-api.js";
import { NodesHandlers } from "./nodes/nodes.http-api.js";
import { PackagesHandlers } from "./packages/packages.http-api.js";
import { ProfilesHandlers } from "./profiles/profiles.http-api.js";
import { RegistriesHandlers } from "./registries/registries.http-api.js";
import { RequestBudgetLayer } from "./request-budget.js";
import { RequestRefusalLayer } from "./request-refusal.js";
import { ResourceDomainsHandlers } from "./resource-domains/resource-domains.http-api.js";
import { ResourceInstancesHandlers } from "./resource-domains/resource-instances.http-api.js";
import { RunsHandlers } from "./runs/runs.http-api.js";
import { SessionsHandlers } from "./sessions/sessions.http-api.js";
import { SshKeysHandlers } from "./ssh-keys/ssh-keys.http-api.js";
import { SystemHandlers } from "./system/system.http-api.js";
import { UsersHandlers } from "./users/users.http-api.js";
import { WorkspacesHandlers } from "./workspaces/workspaces.http-api.js";

const ControlPlaneHandlers = Layer.mergeAll(
  SystemHandlers,
  PackagesHandlers,
  WorkspacesHandlers,
  SshKeysHandlers,
  ConnectedAccountsHandlers,
  ProfilesHandlers,
  InferenceHandlers,
  RunsHandlers,
  SessionsHandlers,
  AccessTokensHandlers,
  RegistriesHandlers,
  GitHubHandlers,
  UsersHandlers,
  BoatAccountsHandlers,
  NodesHandlers,
  ResourceDomainsHandlers,
  ResourceInstancesHandlers,
);

const controlPlaneHttpApi = HttpApiBuilder.layer(ControlPlaneAPI, {
  openapiPath: "/openapi.json",
}).pipe(
  Layer.provide(ControlPlaneHandlers),
  Layer.provide(RequestRefusalLayer),
  Layer.provide(RequestBudgetLayer),
);

/**
 * What the API layer needs: the router's platform services, and per request every repository and
 * capability its handlers yield (`HttpRouter.Request<"Requires", X>`), which the server's one
 * `provideRequest` supplies. Read off the handlers: the server's `RequestServicesLayer`, typed
 * by hand, is where a handler that yields something new fails to compile.
 */
export type ControlPlaneHttpApiServices = Layer.Services<typeof controlPlaneHttpApi>;

/**
 * The contract-first control-plane API, its handlers registered and `/openapi.json` served. It
 * provides no service and fails to build with no error; its handlers' request services (every
 * repository and capability they yield) stay open for the server's one `provideRequest`.
 */
export const ControlPlaneHttpApiLayer: Layer.Layer<never, never, ControlPlaneHttpApiServices> =
  controlPlaneHttpApi;
