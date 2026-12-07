/**
 * Effect operations over the derived control-plane client. Thin: each yields the client and calls one
 * contract endpoint, returning the WIRE type. The facade maps wire -> public types and the runtime
 * maps the typed Effect failure -> a plain `SealantError`. Keeping these here (rather than inline in
 * the facade) keeps the wire surface in one place and unit-testable.
 */
import type {
  ApplyWorkspaceDotfilesRequest,
  ApplyWorkspaceNetworkPolicyRequest,
  GetWorkspaceNetworkPolicyQuery,
  RevokeWorkspaceAccessRequest,
  BindWorkspaceRequest,
  CancelWorkspaceCreateRequest,
  FlushWorkspaceCaptureRequest,
  GetWorkspaceCaptureStatusQuery,
  CloseSessionRequest,
  CreateAccessTokenRequest,
  ConnectedAccountProvider,
  CreateConnectedAccountRequest,
  CreateBoatAccountRequest,
  CreateNodePairingRequest,
  RotateBoatAccountKeyRequest,
  SetBoatAccountOrganizationRequest,
  CreateSshKeyRequest,
  EnsureUserRequest,
  PersonBindingWire,
  CreateRunRequest,
  CreateSessionAsUserRequest,
  CreateSessionRequest,
  CreateWorkspaceRequest,
  ExecWorkspaceAsUserRequest,
  ExecWorkspaceRequest,
  ExpireWorkspaceRequest,
  ClearWorkspaceSshUserQuery,
  GetRunScrollbackQuery,
  GetRunTimelineQuery,
  GetSessionOutputQuery,
  InferenceRespondRequest,
  ListResourceDomainMembersQuery,
  ResourceDomainBudgetLimits,
  SetResourceDomainBudgetRequest,
  ListRunsQuery,
  ListSessionsQuery,
  ListWorkspacesQuery,
  MarkConnectedAccountInvalidRequest,
  ReplanWorkspaceCaptureRequest,
  RecoverWorkspaceRequest,
  RestartWorkspaceRequest,
  SessionInputRequest,
  InspectWorkspaceImageRequest,
  PutWorkspaceCredentialsRequest,
  ResourceDomainMemberDecisionRequest,
  PruneWorkspaceCredentialsRequest,
  ReleaseWorkspaceCredentialsQuery,
  ListWorkspaceCredentialsQuery,
  SessionResizeRequest,
  SessionSignalRequest,
  SetConnectedAccountDefaultRequest,
  StopWorkspaceRequest,
  UpdateRunRequest,
  UpResourceInstanceRequest,
} from "@sealant/api-contracts";
import {
  ResourceInstanceId,
  ResourceInstanceKey,
  ResourceReachAliases,
  ResourceWorktreeKey,
} from "@sealant/api-contracts";
import { Effect, Schema } from "effect";

import { CurrentRequestPriority, SealantApiClient } from "./api-client/service.js";

// ---- workspaces ----

export const createWorkspaceOp = (payload: CreateWorkspaceRequest, idempotencyKey?: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.createWorkspace({
      payload,
      headers: idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey },
    }),
  );

export const getWorkspaceOp = (workspaceId: string, ownerUserId?: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.getWorkspace({
      params: { workspaceId },
      query: ownerUserId === undefined ? {} : { ownerUserId },
    }),
  );

export const getWorkspaceCreateOp = (idempotencyKey: string, ownerUserId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.getWorkspaceCreate({
      params: { idempotencyKey },
      query: { ownerUserId },
    }),
  );

export const cancelWorkspaceCreateOp = (
  idempotencyKey: string,
  payload: CancelWorkspaceCreateRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.cancelWorkspaceCreate({ params: { idempotencyKey }, payload }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

export const listWorkspacesOp = (query: ListWorkspacesQuery) =>
  Effect.flatMap(SealantApiClient, (client) => client.workspaces.listWorkspaces({ query }));

export const execWorkspaceOp = (workspaceId: string, payload: ExecWorkspaceRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.execWorkspace({ params: { workspaceId }, payload }),
  );

/** An exec as a Linux user: its own route, which a control plane that cannot run one answers 404. */
export const execWorkspaceAsUserOp = (workspaceId: string, payload: ExecWorkspaceAsUserRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.execWorkspaceAsUser({ params: { workspaceId }, payload }),
  );

/**
 * `execWorkspaceOp` answered in its request once the run settled: the run, and each started
 * command's exit code and bounded output (`POST /v1/workspaces/:id/exec-sync`).
 */
export const execWorkspaceSyncOp = (workspaceId: string, payload: ExecWorkspaceRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.execWorkspaceSync({ params: { workspaceId }, payload }),
  );

/** `execWorkspaceSyncOp` as a Linux user: its own route, which an older control plane answers 404. */
export const execWorkspaceSyncAsUserOp = (
  workspaceId: string,
  payload: ExecWorkspaceAsUserRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.execWorkspaceSyncAsUser({ params: { workspaceId }, payload }),
  );

export const applyWorkspaceDotfilesOp = (
  workspaceId: string,
  payload: ApplyWorkspaceDotfilesRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.applyWorkspaceDotfiles({ params: { workspaceId }, payload }),
  );

export const bindWorkspaceOp = (workspaceId: string, payload: BindWorkspaceRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.bindWorkspace({ params: { workspaceId }, payload }),
  );

export const flushWorkspaceCaptureOp = (
  workspaceId: string,
  payload: FlushWorkspaceCaptureRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.flushWorkspaceCapture({ params: { workspaceId }, payload }),
  );

export const getWorkspaceCaptureStatusOp = (
  workspaceId: string,
  query: GetWorkspaceCaptureStatusQuery,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.getWorkspaceCaptureStatus({ params: { workspaceId }, query }),
  );

export const replanWorkspaceCaptureOp = (
  workspaceId: string,
  payload: ReplanWorkspaceCaptureRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.replanWorkspaceCapture({ params: { workspaceId }, payload }),
  );

export const stopWorkspaceOp = (workspaceId: string, payload: StopWorkspaceRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.stopWorkspace({ params: { workspaceId }, payload }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

export const recoverWorkspaceOp = (workspaceId: string, payload: RecoverWorkspaceRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.recoverWorkspace({ params: { workspaceId }, payload }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

export const restartWorkspaceOp = (workspaceId: string, payload: RestartWorkspaceRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.restartWorkspace({ params: { workspaceId }, payload }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

/** The runtimes this install launches and what each supports (`GET /v1/workspaces/runtimes`). */
export const listWorkspaceRuntimesOp = () =>
  Effect.flatMap(SealantApiClient, (client) => client.workspaces.listWorkspaceRuntimes({}));

export const inspectWorkspaceImageOp = (payload: InspectWorkspaceImageRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.inspectWorkspaceImage({ payload }),
  );

export const putWorkspaceCredentialsOp = (
  workspaceId: string,
  payload: PutWorkspaceCredentialsRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.putWorkspaceCredentials({ params: { workspaceId }, payload }),
  );

/** Remove unused credential placements in one home. */
export const pruneWorkspaceCredentialsOp = (
  workspaceId: string,
  payload: PruneWorkspaceCredentialsRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.pruneWorkspaceCredentials({ params: { workspaceId }, payload }),
  );

export const releaseWorkspaceCredentialsOp = (
  workspaceId: string,
  query: ReleaseWorkspaceCredentialsQuery,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.releaseWorkspaceCredentials({ params: { workspaceId }, query }),
  );

export const listWorkspaceCredentialsOp = (
  workspaceId: string,
  query: ListWorkspaceCredentialsQuery,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.listWorkspaceCredentials({ params: { workspaceId }, query }),
  );

export const expireWorkspaceOp = (workspaceId: string, payload: ExpireWorkspaceRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.expireWorkspace({ params: { workspaceId }, payload }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

export const clearWorkspaceSshUserOp = (workspaceId: string, query: ClearWorkspaceSshUserQuery) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.clearWorkspaceSshUser({ params: { workspaceId }, query }),
  );

/** Replace a workspace's network policy and brokered secrets; a running egress proxy takes them. */
export const applyWorkspaceNetworkPolicyOp = (
  workspaceId: string,
  payload: ApplyWorkspaceNetworkPolicyRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.applyWorkspaceNetworkPolicy({ params: { workspaceId }, payload }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

/** Revoke brokered secrets, hosts or every grant of a workspace, durably. */
export const revokeWorkspaceAccessOp = (
  workspaceId: string,
  payload: RevokeWorkspaceAccessRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.revokeWorkspaceAccess({ params: { workspaceId }, payload }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

/** A workspace's network policy, brokered secrets (no values), revocations and proxy state. */
export const getWorkspaceNetworkPolicyOp = (
  workspaceId: string,
  query: GetWorkspaceNetworkPolicyQuery,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.workspaces.getWorkspaceNetworkPolicy({ params: { workspaceId }, query }),
  );

// ---- runs ----

/** With `idempotencyKey`, a retried create answers the run the first one made (and is retry-safe). */
export const createRunOp = (payload: CreateRunRequest, idempotencyKey?: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.runs.createRun({
      payload,
      headers: idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey },
    }),
  );

const ownerQuery = (ownerUserId: string | undefined) =>
  ownerUserId === undefined ? {} : { ownerUserId };

export const getRunOp = (runId: string, ownerUserId?: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.runs.getRun({ params: { runId }, query: ownerQuery(ownerUserId) }),
  );

export const listRunsOp = (query: ListRunsQuery) =>
  Effect.flatMap(SealantApiClient, (client) => client.runs.listRuns({ query }));

export const updateRunOp = (runId: string, payload: UpdateRunRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.runs.updateRun({ params: { runId }, payload }),
  );

export const getRunTimelineOp = (runId: string, query: GetRunTimelineQuery) =>
  Effect.flatMap(SealantApiClient, (client) =>
    Effect.map(client.runs.getRunTimeline({ params: { runId }, query }), (r) => r.items),
  );

export const getRunScrollbackOp = (runId: string, query: GetRunScrollbackQuery) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.runs.getRunScrollback({ params: { runId }, query }),
  );

export const getRunLossOp = (runId: string, ownerUserId?: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.runs.getRunLoss({ params: { runId }, query: ownerQuery(ownerUserId) }),
  );

export const getRunChangesOp = (runId: string, ownerUserId?: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.runs.getRunChanges({ params: { runId }, query: ownerQuery(ownerUserId) }),
  );

// ---- sessions ----

export const createSessionOp = (payload: CreateSessionRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.sessions.createSession({ payload, headers: {} }),
  );

/** A session as a Linux user: its own route, which a control plane that cannot open one answers 404. */
export const createSessionAsUserOp = (payload: CreateSessionAsUserRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.sessions.createSessionAsUser({ payload, headers: {} }),
  );

export const getSessionOp = (sessionId: string, ownerUserId?: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.sessions.getSession({
      params: { sessionId },
      headers: {},
      query: ownerUserId === undefined ? {} : { ownerUserId },
    }),
  );

export const listSessionsOp = (query: ListSessionsQuery) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.sessions.listSessions({ query, headers: {} }),
  );

export const getSessionOutputOp = (sessionId: string, query: GetSessionOutputQuery) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.sessions.getSessionOutput({ params: { sessionId }, headers: {}, query }),
  );

export const sendSessionInputOp = (sessionId: string, payload: SessionInputRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.sessions.sendSessionInput({ params: { sessionId }, headers: {}, payload }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

export const resizeSessionOp = (sessionId: string, payload: SessionResizeRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.sessions.resizeSession({ params: { sessionId }, headers: {}, payload }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

export const signalSessionOp = (sessionId: string, payload: SessionSignalRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.sessions.signalSession({ params: { sessionId }, headers: {}, payload }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

export const closeSessionOp = (sessionId: string, payload: CloseSessionRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.sessions.closeSession({ params: { sessionId }, headers: {}, payload }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

// ---- access tokens ----

export const createAccessTokenOp = (payload: CreateAccessTokenRequest) =>
  Effect.flatMap(SealantApiClient, (client) => client.accessTokens.createAccessToken({ payload }));

// ---- users ----

export const ensureUserOp = (payload: EnsureUserRequest) =>
  Effect.flatMap(SealantApiClient, (client) => client.users.ensureUser({ payload }));

export const bindUserPersonOp = (userId: string, payload: PersonBindingWire) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.users.bindUserPerson({ params: { userId }, payload }),
  );

export const getUserOp = (userId: string) =>
  Effect.flatMap(SealantApiClient, (client) => client.users.getUser({ params: { userId } }));

// ---- boat accounts ----

export const createBoatAccountOp = (payload: CreateBoatAccountRequest) =>
  Effect.flatMap(SealantApiClient, (client) => client.boatAccounts.createBoatAccount({ payload }));

export const listBoatAccountsOp = () =>
  Effect.flatMap(SealantApiClient, (client) => client.boatAccounts.listBoatAccounts({}));

export const rotateBoatAccountKeyOp = (
  boatAccountId: string,
  payload: RotateBoatAccountKeyRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.boatAccounts.rotateBoatAccountKey({ params: { boatAccountId }, payload }),
  );

export const setBoatAccountOrganizationOp = (
  boatAccountId: string,
  payload: SetBoatAccountOrganizationRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.boatAccounts.setBoatAccountOrganization({ params: { boatAccountId }, payload }),
  );

export const checkBoatAccountOp = (boatAccountId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.boatAccounts.checkBoatAccount({ params: { boatAccountId } }),
  );

export const proveBoatAccountOp = (boatAccountId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.boatAccounts.proveBoatAccount({ params: { boatAccountId } }),
  );

export const getBoatInstallKeyOp = () =>
  Effect.flatMap(SealantApiClient, (client) => client.boatAccounts.getBoatInstallKey({}));

export const checkBoatInstallKeyOp = () =>
  Effect.flatMap(SealantApiClient, (client) => client.boatAccounts.checkBoatInstallKey({}));

export const removeBoatAccountOp = (boatAccountId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.boatAccounts.removeBoatAccount({ params: { boatAccountId } }),
  );

// ---- connected accounts ----

export const listConnectedAccountsOp = (ownerUserId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.connectedAccounts.listConnectedAccounts({ query: { ownerUserId } }),
  );

export const createConnectedAccountOp = (payload: CreateConnectedAccountRequest) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.connectedAccounts.createConnectedAccount({ payload }),
  );

export const archiveConnectedAccountOp = (connectedAccountId: string, ownerUserId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.connectedAccounts.archiveConnectedAccount({
      params: { connectedAccountId },
      query: { ownerUserId },
    }),
  );

export const setConnectedAccountDefaultOp = (
  provider: ConnectedAccountProvider,
  payload: SetConnectedAccountDefaultRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.connectedAccounts.setConnectedAccountDefault({ params: { provider }, payload }),
  );

export const markConnectedAccountInvalidOp = (
  connectedAccountId: string,
  payload: MarkConnectedAccountInvalidRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.connectedAccounts.markConnectedAccountInvalid({
      params: { connectedAccountId },
      payload,
    }),
  );

// ---- inference ----

export const inferenceRespondOp = (payload: InferenceRespondRequest) =>
  Effect.flatMap(SealantApiClient, (client) => client.inference.respond({ payload }));

// ---- system ----

export const getIndexOp = () =>
  Effect.flatMap(SealantApiClient, (client) => client.system.getIndex({}));

export const getSetupStateOp = () =>
  Effect.flatMap(SealantApiClient, (client) => client.system.getSetupState({}));

// ---- ssh keys ----

export const createSshKeyOp = (payload: CreateSshKeyRequest) =>
  Effect.flatMap(SealantApiClient, (client) => client.sshKeys.createSshKey({ payload }));

export const listSshKeysOp = (ownerUserId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.sshKeys.listSshKeys({ query: { ownerUserId } }),
  );

export const archiveSshKeyOp = (sshKeyId: string, ownerUserId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.sshKeys.archiveSshKey({ params: { sshKeyId }, query: { ownerUserId } }),
  );

// ---- resource domains (the SDK's scopes) ----

export const ensureResourceDomainOp = (
  key: string,
  budget?: ResourceDomainBudgetLimits,
  ownerKind?: "project" | "organization" | "instance",
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.resourceDomains.ensureResourceDomain({
      payload: {
        key,
        ...(budget === undefined ? {} : { budget }),
        ...(ownerKind === undefined ? {} : { ownerKind }),
      },
    }),
  );

export const getResourceDomainOp = (resourceDomainId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.resourceDomains.getResourceDomain({ params: { resourceDomainId } }),
  );

export const grantResourceDomainMemberOp = (
  resourceDomainId: string,
  userId: string,
  payload: ResourceDomainMemberDecisionRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.resourceDomains.grantResourceDomainMember({
      params: { resourceDomainId, userId },
      payload,
    }),
  );

export const revokeResourceDomainMemberOp = (
  resourceDomainId: string,
  userId: string,
  payload: ResourceDomainMemberDecisionRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.resourceDomains.revokeResourceDomainMember({
      params: { resourceDomainId, userId },
      payload,
    }),
  );

export const getResourceDomainMemberOp = (resourceDomainId: string, userId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.resourceDomains.getResourceDomainMember({ params: { resourceDomainId, userId } }),
  );

export const listResourceDomainMembersOp = (
  resourceDomainId: string,
  query: ListResourceDomainMembersQuery,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.resourceDomains.listResourceDomainMembers({ params: { resourceDomainId }, query }),
  );

export const getResourceDomainBudgetOp = (resourceDomainId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.resourceDomains.getResourceDomainBudget({ params: { resourceDomainId } }),
  );

export const setResourceDomainBudgetOp = (
  resourceDomainId: string,
  payload: SetResourceDomainBudgetRequest,
) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.resourceDomains.setResourceDomainBudget({ params: { resourceDomainId }, payload }),
  );

// ---- resource instances (a scope's `instances`, `workspaces` and `archive`) ----

/** The key, checked as the contract checks it; an invalid one fails before any request. */
const instanceKey = (key: string) => Effect.try(() => ResourceInstanceKey.make(key));

export const upResourceInstanceOp = (
  resourceDomainId: string,
  key: string,
  payload: UpResourceInstanceRequest,
) =>
  Effect.flatMap(Effect.all([SealantApiClient, instanceKey(key)]), ([client, checked]) =>
    client.resourceInstances.upResourceInstance({
      params: { resourceDomainId, key: checked },
      payload,
    }),
  );

export const getResourceInstanceOp = (resourceDomainId: string, key: string) =>
  Effect.flatMap(Effect.all([SealantApiClient, instanceKey(key)]), ([client, checked]) =>
    client.resourceInstances.getResourceInstance({ params: { resourceDomainId, key: checked } }),
  );

export const listResourceInstancesOp = (resourceDomainId: string, archived: boolean) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.resourceInstances.listResourceInstances({
      params: { resourceDomainId },
      query: { archived: archived ? "true" : "false" },
    }),
  );

export const stopResourceInstanceOp = (resourceDomainId: string, key: string, by: string) =>
  Effect.flatMap(Effect.all([SealantApiClient, instanceKey(key)]), ([client, checked]) =>
    client.resourceInstances.stopResourceInstance({
      params: { resourceDomainId, key: checked },
      payload: { by },
    }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

export const archiveResourceInstanceOp = (resourceDomainId: string, key: string) =>
  Effect.flatMap(Effect.all([SealantApiClient, instanceKey(key)]), ([client, checked]) =>
    client.resourceInstances.archiveResourceInstance({
      params: { resourceDomainId, key: checked },
    }),
  );

export const purgeResourceInstanceOp = (
  resourceDomainId: string,
  key: string,
  expectedInstanceId: string,
) =>
  Effect.flatMap(
    Effect.all([
      SealantApiClient,
      instanceKey(key),
      Effect.try(() => ResourceInstanceId.make(expectedInstanceId)),
    ]),
    ([client, checked, id]) =>
      client.resourceInstances.purgeResourceInstance({
        params: { resourceDomainId, key: checked },
        payload: { expectedInstanceId: id },
      }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));

export const linkResourceWorkspaceOp = (
  resourceDomainId: string,
  workspaceId: string,
  worktreeKey: string,
  aliases?: Readonly<Record<string, "project" | "worktree">>,
) =>
  Effect.flatMap(
    Effect.all([
      SealantApiClient,
      Effect.try(() => ResourceWorktreeKey.make(worktreeKey)),
      aliases === undefined
        ? Effect.succeed(undefined)
        : Schema.decodeUnknownEffect(ResourceReachAliases)(aliases),
    ]),
    ([client, checked, reach]) =>
      client.resourceInstances.linkResourceWorkspace({
        params: { resourceDomainId, workspaceId },
        payload:
          reach === undefined ? { worktreeKey: checked } : { worktreeKey: checked, aliases: reach },
      }),
  );

export const archiveResourceDomainOp = (resourceDomainId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.resourceInstances.archiveResourceDomain({ params: { resourceDomainId } }),
  );

// ---- paired compute nodes ----

export const createNodePairingOp = (payload: CreateNodePairingRequest) =>
  Effect.flatMap(SealantApiClient, (client) => client.nodes.createNodePairing({ payload }));

export const listNodesOp = (ownerUserId: string) =>
  Effect.flatMap(SealantApiClient, (client) => client.nodes.listNodes({ query: { ownerUserId } }));

export const getNodeOp = (nodeId: string, ownerUserId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.nodes.getNode({ params: { nodeId }, query: { ownerUserId } }),
  );

export const revokeNodeOp = (nodeId: string, ownerUserId: string) =>
  Effect.flatMap(SealantApiClient, (client) =>
    client.nodes.revokeNode({ params: { nodeId }, query: { ownerUserId } }),
  ).pipe(Effect.provideService(CurrentRequestPriority, "interactive"));
