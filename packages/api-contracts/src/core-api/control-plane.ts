import { HttpApi, OpenApi } from "effect/http-api";

import { AccessTokensGroup } from "./access-tokens.js";
import { BoatAccountsGroup } from "./boat-accounts.js";
import { RequestBudget } from "./budgets.js";
import { ConnectedAccountsGroup } from "./connected-accounts.js";
import { GitHubGroup } from "./github.js";
import { InferenceGroup } from "./inference.js";
import { NodesGroup } from "./nodes.js";
import { PackagesGroup } from "./packages.js";
import { ProfilesGroup } from "./profiles.js";
import { RegistriesGroup } from "./registries.js";
import { RequestRefusal } from "./request-refusal.js";
import { ResourceDomainsGroup } from "./resource-domains.js";
import { ResourceInstancesGroup } from "./resource-instances.js";
import { RunsGroup } from "./runs.js";
import { SessionsGroup } from "./sessions.js";
import { SshKeysGroup } from "./ssh-keys.js";
import { SystemGroup } from "./system.js";
import { UsersGroup } from "./users.js";
import { WorkspacesGroup } from "./workspaces.js";

export const ControlPlaneAPI = HttpApi.make("sealantControlPlaneApi")
  .add(SystemGroup)
  .add(PackagesGroup.prefix("/v1/packages"))
  .add(WorkspacesGroup.prefix("/v1/workspaces"))
  .add(SshKeysGroup.prefix("/v1/ssh-keys"))
  .add(ConnectedAccountsGroup.prefix("/v1/connected-accounts"))
  .add(ProfilesGroup.prefix("/v1/profiles"))
  .add(InferenceGroup.prefix("/v1/inference"))
  .add(RunsGroup.prefix("/v1/runs"))
  .add(SessionsGroup.prefix("/v1/sessions"))
  .add(AccessTokensGroup.prefix("/v1/access-tokens"))
  .add(RegistriesGroup.prefix("/v1/registries"))
  .add(GitHubGroup.prefix("/v1/github"))
  .add(UsersGroup.prefix("/v1/users"))
  .add(BoatAccountsGroup.prefix("/v1/boat-accounts"))
  .add(NodesGroup.prefix("/v1/nodes"))
  .add(ResourceDomainsGroup.prefix("/v1/resource-domains"))
  .add(ResourceInstancesGroup.prefix("/v1/resource-domains"))
  // Last, so it reaches every endpoint above (`HttpApi.middleware` skips endpoints added after it).
  .middleware(RequestRefusal)
  .middleware(RequestBudget)
  .annotate(OpenApi.Title, "Sealant Control Plane API")
  .annotate(OpenApi.Version, "0.0.0")
  .annotate(OpenApi.Description, "Sealant control-plane HTTP API.");
