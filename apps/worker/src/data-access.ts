/**
 * Every repository and runtime client the worker's handlers and sweeps reach, built once over the
 * root's one `SealantDB`. The handlers and sweeps yield what they use; the root provides this
 * layer once, so the worker holds one instance of each and one Postgres pool.
 */
import {
  CredentialPlacementRepoLive,
  DatabaseTransactionLive,
  GitHubInstallationRepoLive,
  GitHubInstallationRepositoryCacheRepoLive,
  ResourceDomainRepoLive,
  RunExecDispatchRepoLive,
  RunRepoLive,
  type SealantDB,
  WorkspaceAttemptRepoLive,
  WorkspaceCredentialHomeRepoLive,
  workspaceEgressRepoLayer,
  WorkspaceRepoLive,
  WorkspaceSessionRepoLive,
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
} from "@sealant/db";
import { InlineByteaArtifactStoreLive, PostgresTelemetrySinkLive } from "@sealant/telemetry";
import { SealantRuntimeControlLive } from "@sealant/workspaces";
import { type Config, Layer } from "effect";

const Repositories = Layer.mergeAll(
  ConnectedAccountRepoLayer.layer,
  ConnectedAccountSyncRepoLayer.layer,
  ConnectedAccountBindingRepoLayer.layer,
  CredentialPlacementRepoLive,
  DatabaseTransactionLive,
  GitHubInstallationRepoLive,
  GitHubInstallationRepositoryCacheRepoLive,
  ResourceDomainRepoLive,
  ResourceInstanceRepoLayer.layer,
  ResourceLinkRepoLayer.layer,
  ResourceNetworkRepoLayer.layer,
  RunExecDispatchRepoLive,
  RunRepoLive,
  WorkspaceAttemptRepoLive,
  WorkspaceBuildJobRepoLayer.layer,
  WorkspaceBuildJobStateRepoLayer.layer,
  WorkspaceCaptureDrainRepoLayer.layer,
  WorkspaceCaptureObservationRepoLayer.layer,
  WorkspaceCaptureDeletionRepoLayer.layer,
  WorkspaceCaptureRecoveryRepoLayer.layer,
  WorkspaceCredentialHomeRepoLive,
  workspaceEgressRepoLayer,
  WorkspaceRepoLive,
  WorkspaceRuntimeInstanceRepoLayer.layer,
  WorkspaceRuntimeLaunchRepoLayer.layer,
  WorkspaceRuntimeRemainsRepoLayer.layer,
  WorkspaceSessionRepoLive,
);

/** The telemetry log an exec run records into, over the same pool. */
const TelemetrySink = PostgresTelemetrySinkLive.pipe(Layer.provide(InlineByteaArtifactStoreLive));

const WorkerDataAccessOpen = Layer.mergeAll(Repositories, TelemetrySink, SealantRuntimeControlLive);

/** What the worker's handlers and sweeps may yield. */
export type WorkerServices = Layer.Success<typeof WorkerDataAccessOpen>;

export const layer: Layer.Layer<WorkerServices, Config.ConfigError, SealantDB> =
  WorkerDataAccessOpen;
