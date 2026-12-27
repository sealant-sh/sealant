/**
 * @sealant/sdk — the fluent public SDK for Sealant.
 *
 * Create a live workspace around a real repository, run the harness you already use, stream progress
 * while it works, and keep the replayable execution record after the workspace is gone:
 *
 *   import { Sealant, opencode } from "@sealant/sdk"
 *
 *   const sealant = new Sealant({ baseUrl: "http://localhost:8080" })
 *   const workspace = await sealant.workspaces.create({
 *     repository: "github.com/acme/billing-service",
 *     harness: opencode(),
 *   })
 *   const run = await workspace.harness.run("Round invoice totals once, after applying the discount.")
 *   await run.record.replay()
 */
export { Sealant } from "./client.js";
// The Effect SDK (`@sealant/sdk/effect`), for a Promise-first app that also composes Effects.
export * as SealantEffect from "./effect/index.js";
export { antigravity, claudeCode, codex, customHarness, opencode, pi } from "./harness.js";
export {
  ForwardDialError,
  type ForwardDialFailure,
  type ForwardDialReason,
  ForwardResetError,
  SealantApiError,
  SealantBoatError,
  SealantBudgetExceededError,
  SealantError,
  SealantNotImplementedError,
  SealantRuntimeError,
  SealantTimeoutError,
} from "./errors.js";
export type * from "./types.js";
// Why Boat refused a call for a Boat workspace (`SealantBoatError.boat`): a closed set of kinds.
export {
  BOAT_FAILURE_KINDS,
  BOAT_RETRYABLE_FAILURE_KINDS,
  BOAT_DEFAULT_ACCOUNT_ID,
  type BoatFailure,
  type BoatFailureKind,
  type BoatKeyNotObserved,
  type BoatKeyProof,
  type BoatKeyProofStep,
  type BoatKeyProofStepName,
  type BoatKeyReport,
  type BoatKeyBilling,
  type BoatKeyWalletChoice,
  type BoatWallet,
  BOAT_KEY_PROOF_STEPS,
} from "@sealant/api-contracts";
export type {
  EnsuredScope,
  ScopeBudget,
  ScopeBudgetDimension,
  ScopeBudgetLimits,
  ScopeBudgets,
  ScopeClient,
  ScopeInfo,
  ScopeMember,
  ScopeMemberDecision,
  ScopeMemberPage,
  ScopeMembers,
  ScopesNamespace,
} from "./scopes.js";
export type {
  ScopeArchivedVolume,
  ScopeExecResult,
  ScopeInstance,
  ScopeInstances,
  ScopeInstanceSpec,
  ScopeInstanceState,
  ScopeInstanceStopReason,
  ScopeInstancePurgeResult,
  ScopeWorkspaces,
} from "./scope-instances.js";
// The workspace environment policy (`CreateOptions.env` validation) is public API: downstream
// products validate at their own boundaries with the exact rules the platform enforces.
export {
  findWorkspaceEnvReservedRule,
  findWorkspaceSecretEnvReservedRule,
  formatWorkspaceEnvIssue,
  parseWorkspaceEnv,
  parseWorkspaceSecretEnv,
  WORKSPACE_ENV_MAX_ENTRIES,
  WORKSPACE_ENV_MAX_NAME_LENGTH,
  WORKSPACE_ENV_MAX_TOTAL_BYTES,
  WORKSPACE_ENV_MAX_VALUE_BYTES,
  WORKSPACE_ENV_NAME_PATTERN,
  WORKSPACE_ENV_SECRET_MARKERS,
} from "@sealant/api-contracts/workspace-environment";
export type {
  WorkspaceEnvIssue,
  WorkspaceEnvParseResult,
  WorkspaceEnvReservedRule,
} from "@sealant/api-contracts/workspace-environment";
// The network policy and brokered-secret rules (`CreateOptions.networkPolicy`,
// `CreateOptions.brokeredSecrets`) are public API for the same reason: the control plane's own.
export {
  brokeredSecretsProblems,
  brokeredSecretValuesProblems,
  FORBIDDEN_BROKERED_HEADER_NAMES,
  needsEgressProxy,
  networkPolicyProblems,
} from "@sealant/api-contracts/network-policy";
export type {
  BrokeredSecret,
  NetworkPolicy,
  NetworkPolicyAllowHost,
  NetworkPolicyMirror,
  NetworkPolicyMode,
  NetworkPolicyResource,
} from "@sealant/api-contracts/network-policy";
// What a capture session's channel answers on `plan.get` for a session that holds repositories
// (sealantd ADR-0016): the channel is the caller's own service, so its contract is public API.
export {
  CAPTURE_REPOSITORIES_FEATURE,
  PLAN_REPOSITORY_NAME_PATTERN,
  planHeadSchema,
  planReadsRepositories,
  planRemoteSchema,
  planRepositoriesSchema,
  planRepositorySchema,
} from "@sealant/api-contracts/capture-plan";
export type {
  PlanHead,
  PlanRemote,
  PlanRepositories,
  PlanRepository,
} from "@sealant/api-contracts/capture-plan";
