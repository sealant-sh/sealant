import type { Config } from "effect";
import { Layer } from "effect";

import type { SealantDB } from "./client/service.js";
import * as AccessTokenRepoLayer from "./repositories/access-tokens/layer.js";
import type { AccessTokenRepo } from "./repositories/access-tokens/service.js";
import * as BoatAccountRepoLayer from "./repositories/boat-accounts/account/layer.js";
import type { BoatAccountRepo } from "./repositories/boat-accounts/account/service.js";
import * as BoatInstallRepoLayer from "./repositories/boat-accounts/install/layer.js";
import type { BoatInstallRepo } from "./repositories/boat-accounts/install/service.js";
import * as BoatObjectWalletRepoLayer from "./repositories/boat-accounts/object-wallet/layer.js";
import type { BoatObjectWalletRepo } from "./repositories/boat-accounts/object-wallet/service.js";
import * as BoatAccountRemovalRepoLayer from "./repositories/boat-accounts/removal/layer.js";
import type { BoatAccountRemovalRepo } from "./repositories/boat-accounts/removal/service.js";
import * as BoatWalletRepoLayer from "./repositories/boat-accounts/wallet/layer.js";
import type { BoatWalletRepo } from "./repositories/boat-accounts/wallet/service.js";
import * as BoatKeyProofRepoLayer from "./repositories/boat-key-proofs/layer.js";
import type { BoatKeyProofRepo } from "./repositories/boat-key-proofs/service.js";
import * as BoatRunCreateRepoLayer from "./repositories/boat-runs/create/layer.js";
import type { BoatRunCreateRepo } from "./repositories/boat-runs/create/service.js";
import * as BoatRunDeletionRepoLayer from "./repositories/boat-runs/deletion/layer.js";
import type { BoatRunDeletionRepo } from "./repositories/boat-runs/deletion/service.js";
import * as BoatRunLaunchRepoLayer from "./repositories/boat-runs/launch/layer.js";
import type { BoatRunLaunchRepo } from "./repositories/boat-runs/launch/service.js";
import * as BoatRunRepoLayer from "./repositories/boat-runs/run/layer.js";
import type { BoatRunRepo } from "./repositories/boat-runs/run/service.js";
import * as ComputeNodeTunnelsRepoLayer from "./repositories/compute-node-tunnels/layer.js";
import type { ComputeNodeTunnelsRepo } from "./repositories/compute-node-tunnels/service.js";
import * as ComputeNodesRepoLayer from "./repositories/compute-nodes/layer.js";
import type { ComputeNodesRepo } from "./repositories/compute-nodes/service.js";
import * as ConnectedAccountRepoLayer from "./repositories/connected-accounts/account/layer.js";
import type { ConnectedAccountRepo } from "./repositories/connected-accounts/account/service.js";
import * as ConnectedAccountBindingRepoLayer from "./repositories/connected-accounts/binding/layer.js";
import type { ConnectedAccountBindingRepo } from "./repositories/connected-accounts/binding/service.js";
import * as ConnectedAccountSyncRepoLayer from "./repositories/connected-accounts/sync/layer.js";
import type { ConnectedAccountSyncRepo } from "./repositories/connected-accounts/sync/service.js";
import * as GitHubInstallationRepositoryCacheRepoLayer from "./repositories/github-installation-repositories/layer.js";
import type { GitHubInstallationRepositoryCacheRepo } from "./repositories/github-installation-repositories/service.js";
import * as GitHubInstallationRepoLayer from "./repositories/github-installations/layer.js";
import type { GitHubInstallationRepo } from "./repositories/github-installations/service.js";
import * as GitHubWebhookDeliveryRepoLayer from "./repositories/github-webhook-deliveries/layer.js";
import type { GitHubWebhookDeliveryRepo } from "./repositories/github-webhook-deliveries/service.js";
import * as InferenceUsageRepoLayer from "./repositories/inference-usage/layer.js";
import type { InferenceUsageRepo } from "./repositories/inference-usage/service.js";
import * as PackageResolutionCacheRepoLayer from "./repositories/package-resolution-cache/layer.js";
import type { PackageResolutionCacheRepo } from "./repositories/package-resolution-cache/service.js";
import * as ProfileRepoLayer from "./repositories/profiles/layer.js";
import type { ProfileRepo } from "./repositories/profiles/service.js";
import * as RepositoryProfileRepoLayer from "./repositories/repository-profiles/layer.js";
import type { RepositoryProfileRepo } from "./repositories/repository-profiles/service.js";
import * as ResourceDomainRepoLayer from "./repositories/resource-domains/layer.js";
import type { ResourceDomainRepo } from "./repositories/resource-domains/service.js";
import * as ResourceInstanceRepoLayer from "./repositories/resource-instances/instance/layer.js";
import type { ResourceInstanceRepo } from "./repositories/resource-instances/instance/service.js";
import * as ResourceLinkRepoLayer from "./repositories/resource-instances/link/layer.js";
import type { ResourceLinkRepo } from "./repositories/resource-instances/link/service.js";
import * as ResourceNetworkRepoLayer from "./repositories/resource-instances/network/layer.js";
import type { ResourceNetworkRepo } from "./repositories/resource-instances/network/service.js";
import * as RunRepoLayer from "./repositories/runs/layer.js";
import type { RunRepo } from "./repositories/runs/service.js";
import * as SshKeyRepoLayer from "./repositories/ssh-keys/layer.js";
import type { SshKeyRepo } from "./repositories/ssh-keys/service.js";
import * as DatabaseTransactionLayer from "./repositories/transaction/layer.js";
import type { DatabaseTransaction } from "./repositories/transaction/service.js";
import * as UserRepoLayer from "./repositories/users/layer.js";
import type { UserRepo } from "./repositories/users/service.js";
import * as WorkspaceAttemptRepoLayer from "./repositories/workspace-attempts/layer.js";
import type { WorkspaceAttemptRepo } from "./repositories/workspace-attempts/service.js";
import * as WorkspaceBuildJobRepoLayer from "./repositories/workspace-build-jobs/job/layer.js";
import type { WorkspaceBuildJobRepo } from "./repositories/workspace-build-jobs/job/service.js";
import * as WorkspaceBuildJobStateRepoLayer from "./repositories/workspace-build-jobs/state/layer.js";
import type { WorkspaceBuildJobStateRepo } from "./repositories/workspace-build-jobs/state/service.js";
import * as WorkspaceCaptureDeletionRepoLayer from "./repositories/workspace-capture-drains/deletion/layer.js";
import type { WorkspaceCaptureDeletionRepo } from "./repositories/workspace-capture-drains/deletion/service.js";
import * as WorkspaceCaptureDrainRepoLayer from "./repositories/workspace-capture-drains/drain/layer.js";
import type { WorkspaceCaptureDrainRepo } from "./repositories/workspace-capture-drains/drain/service.js";
import * as WorkspaceCaptureObservationRepoLayer from "./repositories/workspace-capture-drains/observation/layer.js";
import type { WorkspaceCaptureObservationRepo } from "./repositories/workspace-capture-drains/observation/service.js";
import * as WorkspaceCaptureRecoveryRepoLayer from "./repositories/workspace-capture-drains/recovery/layer.js";
import type { WorkspaceCaptureRecoveryRepo } from "./repositories/workspace-capture-drains/recovery/service.js";
import * as WorkspaceCreateReservationRepoLayer from "./repositories/workspace-create-reservations/layer.js";
import type { WorkspaceCreateReservationRepo } from "./repositories/workspace-create-reservations/service.js";
import * as WorkspaceCredentialHomeRepoLayer from "./repositories/workspace-credential-homes/layer.js";
import type { WorkspaceCredentialHomeRepo } from "./repositories/workspace-credential-homes/service.js";
import * as CredentialPlacementRepoLayer from "./repositories/workspace-credential-placements/layer.js";
import type { CredentialPlacementRepo } from "./repositories/workspace-credential-placements/service.js";
import * as WorkspaceRuntimeInstanceRepoLayer from "./repositories/workspace-runtime-instances/instance/layer.js";
import type { WorkspaceRuntimeInstanceRepo } from "./repositories/workspace-runtime-instances/instance/service.js";
import * as WorkspaceRuntimeLaunchRepoLayer from "./repositories/workspace-runtime-instances/launch/layer.js";
import type { WorkspaceRuntimeLaunchRepo } from "./repositories/workspace-runtime-instances/launch/service.js";
import * as WorkspaceRuntimeRemainsRepoLayer from "./repositories/workspace-runtime-instances/remains/layer.js";
import type { WorkspaceRuntimeRemainsRepo } from "./repositories/workspace-runtime-instances/remains/service.js";
import * as WorkspaceSessionRepoLayer from "./repositories/workspace-sessions/layer.js";
import type { WorkspaceSessionRepo } from "./repositories/workspace-sessions/service.js";
import * as WorkspaceRepoLayer from "./repositories/workspaces/layer.js";
import type { WorkspaceRepo } from "./repositories/workspaces/service.js";

/** Every repository service `ControlPlaneDataAccessLayer` provides. */
export type ControlPlaneDataAccess =
  | AccessTokenRepo
  | ComputeNodesRepo
  | ComputeNodeTunnelsRepo
  | BoatAccountRepo
  | BoatInstallRepo
  | BoatObjectWalletRepo
  | BoatAccountRemovalRepo
  | BoatWalletRepo
  | BoatKeyProofRepo
  | BoatRunCreateRepo
  | BoatRunDeletionRepo
  | BoatRunLaunchRepo
  | BoatRunRepo
  | ConnectedAccountRepo
  | ConnectedAccountBindingRepo
  | ConnectedAccountSyncRepo
  | GitHubInstallationRepositoryCacheRepo
  | GitHubInstallationRepo
  | GitHubWebhookDeliveryRepo
  | InferenceUsageRepo
  | PackageResolutionCacheRepo
  | ProfileRepo
  | RepositoryProfileRepo
  | ResourceDomainRepo
  | ResourceInstanceRepo
  | ResourceLinkRepo
  | ResourceNetworkRepo
  | RunRepo
  | SshKeyRepo
  | DatabaseTransaction
  | UserRepo
  | WorkspaceAttemptRepo
  | WorkspaceBuildJobRepo
  | WorkspaceBuildJobStateRepo
  | WorkspaceCaptureDeletionRepo
  | WorkspaceCaptureDrainRepo
  | WorkspaceCaptureObservationRepo
  | WorkspaceCaptureRecoveryRepo
  | WorkspaceCreateReservationRepo
  | WorkspaceCredentialHomeRepo
  | CredentialPlacementRepo
  | WorkspaceRuntimeInstanceRepo
  | WorkspaceRuntimeLaunchRepo
  | WorkspaceRuntimeRemainsRepo
  | WorkspaceSessionRepo
  | WorkspaceRepo;

/**
 * Full control-plane data access layer.
 *
 * This is a convenience "sane default" for services that need most repository services.
 * It does not construct a SQL client on its own: the app must still provide `SealantDB`, where
 * runtime-specific concerns such as the Postgres URL, pooling knobs and TLS options are known.
 */
export const ControlPlaneDataAccessLayer: Layer.Layer<
  ControlPlaneDataAccess,
  Config.ConfigError,
  SealantDB
> = Layer.mergeAll(
  GitHubInstallationRepoLayer.layer,
  GitHubInstallationRepositoryCacheRepoLayer.layer,
  GitHubWebhookDeliveryRepoLayer.layer,
  RepositoryProfileRepoLayer.layer,
  PackageResolutionCacheRepoLayer.layer,
  WorkspaceRepoLayer.layer,
  WorkspaceAttemptRepoLayer.layer,
  WorkspaceRuntimeInstanceRepoLayer.layer,
  WorkspaceRuntimeLaunchRepoLayer.layer,
  WorkspaceRuntimeRemainsRepoLayer.layer,
  WorkspaceCredentialHomeRepoLayer.layer,
  CredentialPlacementRepoLayer.layer,
  WorkspaceCaptureDrainRepoLayer.layer,
  WorkspaceCaptureObservationRepoLayer.layer,
  WorkspaceCaptureDeletionRepoLayer.layer,
  WorkspaceCaptureRecoveryRepoLayer.layer,
  WorkspaceCreateReservationRepoLayer.layer,
  DatabaseTransactionLayer.layer,
  WorkspaceBuildJobRepoLayer.layer,
  WorkspaceBuildJobStateRepoLayer.layer,
  RunRepoLayer.layer,
  WorkspaceSessionRepoLayer.layer,
  AccessTokenRepoLayer.layer,
  ComputeNodesRepoLayer.layer,
  ComputeNodeTunnelsRepoLayer.layer,
  InferenceUsageRepoLayer.layer,
  ProfileRepoLayer.layer,
  SshKeyRepoLayer.layer,
  UserRepoLayer.layer,
  BoatAccountRepoLayer.layer,
  BoatAccountRemovalRepoLayer.layer,
  BoatWalletRepoLayer.layer,
  BoatObjectWalletRepoLayer.layer,
  BoatInstallRepoLayer.layer,
  BoatKeyProofRepoLayer.layer,
  BoatRunRepoLayer.layer,
  BoatRunCreateRepoLayer.layer,
  BoatRunLaunchRepoLayer.layer,
  BoatRunDeletionRepoLayer.layer,
  ResourceDomainRepoLayer.layer,
  ResourceInstanceRepoLayer.layer,
  ResourceLinkRepoLayer.layer,
  ResourceNetworkRepoLayer.layer,
  ConnectedAccountRepoLayer.layer,
  ConnectedAccountSyncRepoLayer.layer,
  ConnectedAccountBindingRepoLayer.layer,
);
