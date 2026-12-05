import { Layer } from "effect";

import { AccessTokenRepoLive } from "./repositories/access-tokens.js";
import * as BoatAccountRepoLayer from "./repositories/boat-accounts/account/layer.js";
import * as BoatInstallRepoLayer from "./repositories/boat-accounts/install/layer.js";
import * as BoatObjectWalletRepoLayer from "./repositories/boat-accounts/object-wallet/layer.js";
import * as BoatAccountRemovalRepoLayer from "./repositories/boat-accounts/removal/layer.js";
import * as BoatWalletRepoLayer from "./repositories/boat-accounts/wallet/layer.js";
import { BoatKeyProofRepoLive } from "./repositories/boat-key-proofs.js";
import * as BoatRunCreateRepoLayer from "./repositories/boat-runs/create/layer.js";
import * as BoatRunDeletionRepoLayer from "./repositories/boat-runs/deletion/layer.js";
import * as BoatRunLaunchRepoLayer from "./repositories/boat-runs/launch/layer.js";
import * as BoatRunRepoLayer from "./repositories/boat-runs/run/layer.js";
import * as ConnectedAccountRepoLayer from "./repositories/connected-accounts/account/layer.js";
import * as ConnectedAccountBindingRepoLayer from "./repositories/connected-accounts/binding/layer.js";
import * as ConnectedAccountSyncRepoLayer from "./repositories/connected-accounts/sync/layer.js";
import { GitHubInstallationRepositoryCacheRepoLive } from "./repositories/github-installation-repositories.js";
import { GitHubInstallationRepoLive } from "./repositories/github-installations.js";
import { GitHubWebhookDeliveryRepoLive } from "./repositories/github-webhook-deliveries.js";
import { InferenceUsageRepoLive } from "./repositories/inference-usage.js";
import { PackageResolutionCacheRepoLive } from "./repositories/package-resolution-cache.js";
import { ProfileRepoLive } from "./repositories/profiles.js";
import { RepositoryProfileRepoLive } from "./repositories/repository-profiles.js";
import { ResourceDomainRepoLive } from "./repositories/resource-domains.js";
import * as ResourceInstanceRepoLayer from "./repositories/resource-instances/instance/layer.js";
import * as ResourceLinkRepoLayer from "./repositories/resource-instances/link/layer.js";
import * as ResourceNetworkRepoLayer from "./repositories/resource-instances/network/layer.js";
import { RunRepoLive } from "./repositories/runs.js";
import { SshKeyRepoLive } from "./repositories/ssh-keys.js";
import { DatabaseTransactionLive } from "./repositories/transaction.js";
import { UserRepoLive } from "./repositories/users.js";
import { WorkspaceAttemptRepoLive } from "./repositories/workspace-attempts.js";
import * as WorkspaceBuildJobRepoLayer from "./repositories/workspace-build-jobs/job/layer.js";
import * as WorkspaceBuildJobStateRepoLayer from "./repositories/workspace-build-jobs/state/layer.js";
import * as WorkspaceCaptureDeletionRepoLayer from "./repositories/workspace-capture-drains/deletion/layer.js";
import * as WorkspaceCaptureDrainRepoLayer from "./repositories/workspace-capture-drains/drain/layer.js";
import * as WorkspaceCaptureObservationRepoLayer from "./repositories/workspace-capture-drains/observation/layer.js";
import * as WorkspaceCaptureRecoveryRepoLayer from "./repositories/workspace-capture-drains/recovery/layer.js";
import { WorkspaceCreateReservationRepoLive } from "./repositories/workspace-create-reservations.js";
import { WorkspaceCredentialHomeRepoLive } from "./repositories/workspace-credential-homes.js";
import { CredentialPlacementRepoLive } from "./repositories/workspace-credential-placements.js";
import * as WorkspaceRuntimeInstanceRepoLayer from "./repositories/workspace-runtime-instances/instance/layer.js";
import * as WorkspaceRuntimeLaunchRepoLayer from "./repositories/workspace-runtime-instances/launch/layer.js";
import * as WorkspaceRuntimeRemainsRepoLayer from "./repositories/workspace-runtime-instances/remains/layer.js";
import { WorkspaceSessionRepoLive } from "./repositories/workspace-sessions.js";
import { WorkspaceRepoLive } from "./repositories/workspaces.js";

/**
 * GitHub-focused data access layer.
 *
 * This layer intentionally does not construct a SQL client on its own.
 * It expects `SealantDB` to be provided by the app boundary, where runtime-specific
 * concerns such as Postgres URL, pooling knobs, and TLS options are known.
 */
export const GitHubDataAccessLive = Layer.mergeAll(
  GitHubInstallationRepoLive,
  GitHubInstallationRepositoryCacheRepoLive,
  GitHubWebhookDeliveryRepoLive,
  RepositoryProfileRepoLive,
);

/**
 * Full control-plane data access layer.
 *
 * This is a convenience "sane default" for services that need most repository services.
 * As with `GitHubDataAccessLive`, the app must still provide `SealantDB`.
 */
export const ControlPlaneDataAccessLive = Layer.mergeAll(
  GitHubInstallationRepoLive,
  GitHubInstallationRepositoryCacheRepoLive,
  GitHubWebhookDeliveryRepoLive,
  RepositoryProfileRepoLive,
  PackageResolutionCacheRepoLive,
  WorkspaceRepoLive,
  WorkspaceAttemptRepoLive,
  WorkspaceRuntimeInstanceRepoLayer.layer,
  WorkspaceRuntimeLaunchRepoLayer.layer,
  WorkspaceRuntimeRemainsRepoLayer.layer,
  WorkspaceCredentialHomeRepoLive,
  CredentialPlacementRepoLive,
  WorkspaceCaptureDrainRepoLayer.layer,
  WorkspaceCaptureObservationRepoLayer.layer,
  WorkspaceCaptureDeletionRepoLayer.layer,
  WorkspaceCaptureRecoveryRepoLayer.layer,
  WorkspaceCreateReservationRepoLive,
  DatabaseTransactionLive,
  WorkspaceBuildJobRepoLayer.layer,
  WorkspaceBuildJobStateRepoLayer.layer,
  RunRepoLive,
  WorkspaceSessionRepoLive,
  AccessTokenRepoLive,
  InferenceUsageRepoLive,
  ProfileRepoLive,
  SshKeyRepoLive,
  UserRepoLive,
  BoatAccountRepoLayer.layer,
  BoatAccountRemovalRepoLayer.layer,
  BoatWalletRepoLayer.layer,
  BoatObjectWalletRepoLayer.layer,
  BoatInstallRepoLayer.layer,
  BoatKeyProofRepoLive,
  BoatRunRepoLayer.layer,
  BoatRunCreateRepoLayer.layer,
  BoatRunLaunchRepoLayer.layer,
  BoatRunDeletionRepoLayer.layer,
  ResourceDomainRepoLive,
  ResourceInstanceRepoLayer.layer,
  ResourceLinkRepoLayer.layer,
  ResourceNetworkRepoLayer.layer,
  ConnectedAccountRepoLayer.layer,
  ConnectedAccountSyncRepoLayer.layer,
  ConnectedAccountBindingRepoLayer.layer,
);
