/**
 * Every repository and runtime client the worker's handlers and sweeps reach, built once over the
 * root's one `SealantDB`. The handlers and sweeps yield what they use; the root provides this
 * layer once, so the worker holds one instance of each and one Postgres pool.
 */
import {
  type SealantDB,
  ComputeNodesRepoLayer,
  ComputeNodeTunnelsRepoLayer,
  ConnectedAccountRepoLayer,
  ConnectedAccountSyncRepoLayer,
  ConnectedAccountBindingRepoLayer,
  ResourceInstanceRepoLayer,
  ResourceLinkRepoLayer,
  ResourceNetworkRepoLayer,
  WorkspaceBuildJobRepoLayer,
  WorkspaceBuildJobStateRepoLayer,
  WorkspaceCaptureDrainRepoLayer,
  WorkspaceCaptureObservationRepoLayer,
  WorkspaceCaptureDeletionRepoLayer,
  WorkspaceCaptureRecoveryRepoLayer,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  CredentialPlacementRepoLayer,
  DatabaseTransactionLayer,
  GitHubInstallationRepoLayer,
  GitHubInstallationRepositoryCacheRepoLayer,
  ResourceDomainRepoLayer,
  RunExecDispatchRepoLayer,
  RunRepoLayer,
  WorkspaceAttemptRepoLayer,
  WorkspaceCredentialHomeRepoLayer,
  WorkspaceEgressRepoLayer,
  WorkspaceRepoLayer,
  WorkspaceSessionRepoLayer,
} from "@sealant/db";
import { ArtifactStoreLayer, TelemetrySinkLayer } from "@sealant/telemetry";
import { SealantRuntimeLayer } from "@sealant/workspaces";
import { type Config, Layer } from "effect";

const Repositories = Layer.mergeAll(
  ComputeNodesRepoLayer.layer,
  ComputeNodeTunnelsRepoLayer.layer,
  ConnectedAccountRepoLayer.layer,
  ConnectedAccountSyncRepoLayer.layer,
  ConnectedAccountBindingRepoLayer.layer,
  CredentialPlacementRepoLayer.layer,
  DatabaseTransactionLayer.layer,
  GitHubInstallationRepoLayer.layer,
  GitHubInstallationRepositoryCacheRepoLayer.layer,
  ResourceDomainRepoLayer.layer,
  ResourceInstanceRepoLayer.layer,
  ResourceLinkRepoLayer.layer,
  ResourceNetworkRepoLayer.layer,
  RunExecDispatchRepoLayer.layer,
  RunRepoLayer.layer,
  WorkspaceAttemptRepoLayer.layer,
  WorkspaceBuildJobRepoLayer.layer,
  WorkspaceBuildJobStateRepoLayer.layer,
  WorkspaceCaptureDrainRepoLayer.layer,
  WorkspaceCaptureObservationRepoLayer.layer,
  WorkspaceCaptureDeletionRepoLayer.layer,
  WorkspaceCaptureRecoveryRepoLayer.layer,
  WorkspaceCredentialHomeRepoLayer.layer,
  WorkspaceEgressRepoLayer.layer,
  WorkspaceRepoLayer.layer,
  WorkspaceRuntimeInstanceRepoLayer.layer,
  WorkspaceRuntimeLaunchRepoLayer.layer,
  WorkspaceRuntimeRemainsRepoLayer.layer,
  WorkspaceSessionRepoLayer.layer,
);

/** The telemetry log an exec run records into, over the same pool. */
const TelemetrySink = TelemetrySinkLayer.layer.pipe(Layer.provide(ArtifactStoreLayer.layer));

const WorkerDataAccessOpen = Layer.mergeAll(Repositories, TelemetrySink, SealantRuntimeLayer.layer);

/** What the worker's handlers and sweeps may yield. */
export type WorkerServices = Layer.Success<typeof WorkerDataAccessOpen>;

export const layer: Layer.Layer<WorkerServices, Config.ConfigError, SealantDB> =
  WorkerDataAccessOpen;
