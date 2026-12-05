/**
 * Every repository and runtime client the worker's handlers and sweeps reach, built once over the
 * root's one `SealantDB`. The handlers and sweeps yield what they use; the root provides this
 * layer once, so the worker holds one instance of each and one Postgres pool.
 */
import {
  ConnectedAccountRepoLive,
  CredentialPlacementRepoLive,
  DatabaseTransactionLive,
  GitHubInstallationRepoLive,
  GitHubInstallationRepositoryCacheRepoLive,
  ResourceDomainRepoLive,
  ResourceInstanceRepoLive,
  RunExecDispatchRepoLive,
  RunRepoLive,
  type SealantDB,
  WorkspaceAttemptRepoLive,
  WorkspaceBuildJobRepoLive,
  WorkspaceCaptureDrainRepoLive,
  WorkspaceCredentialHomeRepoLive,
  workspaceEgressRepoLayer,
  WorkspaceRepoLive,
  WorkspaceRuntimeInstanceRepoLive,
  WorkspaceSessionRepoLive,
} from "@sealant/db";
import { InlineByteaArtifactStoreLive, PostgresTelemetrySinkLive } from "@sealant/telemetry";
import { SealantRuntimeControlLive } from "@sealant/workspaces";
import { type Config, Layer } from "effect";

const Repositories = Layer.mergeAll(
  ConnectedAccountRepoLive,
  CredentialPlacementRepoLive,
  DatabaseTransactionLive,
  GitHubInstallationRepoLive,
  GitHubInstallationRepositoryCacheRepoLive,
  ResourceDomainRepoLive,
  ResourceInstanceRepoLive,
  RunExecDispatchRepoLive,
  RunRepoLive,
  WorkspaceAttemptRepoLive,
  WorkspaceBuildJobRepoLive,
  WorkspaceCaptureDrainRepoLive,
  WorkspaceCredentialHomeRepoLive,
  workspaceEgressRepoLayer,
  WorkspaceRepoLive,
  WorkspaceRuntimeInstanceRepoLive,
  WorkspaceSessionRepoLive,
);

/** The telemetry log an exec run records into, over the same pool. */
const TelemetrySink = PostgresTelemetrySinkLive.pipe(Layer.provide(InlineByteaArtifactStoreLive));

const WorkerDataAccessOpen = Layer.mergeAll(Repositories, TelemetrySink, SealantRuntimeControlLive);

/** What the worker's handlers and sweeps may yield. */
export type WorkerServices = Layer.Success<typeof WorkerDataAccessOpen>;

export const layer: Layer.Layer<WorkerServices, Config.ConfigError, SealantDB> =
  WorkerDataAccessOpen;
