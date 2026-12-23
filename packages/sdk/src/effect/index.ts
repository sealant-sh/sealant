/**
 * @sealant/sdk/effect — the SDK for Effect programs: services, layers and typed errors, with no
 * Promise in the way.
 *
 *   import { Effect, Layer } from "effect"
 *   import { ActingOwner, SealantConfigLayer, SealantLayer, Workspaces } from "@sealant/sdk/effect"
 *
 *   const ready = Effect.gen(function* () {
 *     const workspaces = yield* Workspaces
 *     return yield* workspaces.waitReady("ws_123")
 *   }).pipe(Effect.provideService(ActingOwner, "usr_alice"))
 *
 *   ready.pipe(Effect.provide(SealantLayer.pipe(Layer.provide(SealantConfigLayer.layerFromEnv))))
 *
 *   - Services: `Workspaces`, `Runs`, `Sessions` (with `attach`, a scoped duplex socket that
 *     resumes across cuts) and `SealantEvents` (the control plane's push channel). Every wait is
 *     woken by events, not a timer.
 *   - Context: `SealantConfig` (where the control plane is, the API key as `Redacted`; built by
 *     `SealantConfigLayer.layer`, `.layerConfig` or `.layerFromEnv`),
 *     `ActingOwner` (who a call acts for, per fiber: one layer serves every user) and
 *     `RequestPriority`.
 *   - Layers: `SealantLayer` (fetch and the global `WebSocket` provided; needs `SealantConfig`)
 *     and `SealantLayerNoInfra` (bring your own `HttpClient` and `WebSocketConstructor`), and each
 *     service's own `layer` and `layerNoDeps`.
 *   - Errors: every failure is a `Schema.TaggedError` — the contract's (`WorkspaceNotFoundError`,
 *     …) and the SDK's (`SealantTransportError`, `SealantWaitTimeoutError`, …) — for
 *     `Effect.catchTag`.
 *
 * Below the services: `SealantApiClient`, the client derived from `@sealant/api-contracts`, and
 * one operation effect per contract endpoint (`createWorkspaceOp`, …), in wire types. A person's
 * logins and dotfiles in a workspace have effects in the facade's public types too
 * (`putWorkspaceCredentials`, `applyWorkspaceDotfiles`, …), as do creating and stopping a
 * workspace (`createWorkspace`, `stopWorkspace`) and reading a run's record
 * (`runRecordCommands`, `runRecordTranscript`, `runRecordLoss`).
 */

// Configuration and per-fiber context.
export { DEFAULT_OWNER_USER_ID, DEFAULT_REGISTRY_ID, SealantConfig } from "./config/service.js";
export type { SealantConfigOptions, SealantConfigShape } from "./config/service.js";
export * as SealantConfigLayer from "./config/layer.js";
export { ActingOwner, currentOwner, RequestPriority } from "./context.js";
export type { RequestPriorityLevel } from "./context.js";

// The SDK's own errors (the contract's are re-exported below).
export {
  SealantStreamRefusedError,
  SealantTransportError,
  SealantWaitTimeoutError,
  SessionAttachError,
  SessionEndedError,
  WorkspaceSettledError,
} from "./errors.js";
export type { SealantSdkError, SessionAttachFailure, Transported } from "./errors.js";
export type { EndpointError } from "./endpoint.js";

// The services, each with its layers as a namespace (`WorkspacesLayer.layer`, `.layerNoDeps`).
export { SealantEvents } from "./events/service.js";
export type { EventFilter, SealantEventsShape, WakeOptions, Wakeups } from "./events/service.js";
export * as SealantEventsLayer from "./events/layer.js";
export { Workspaces } from "./workspaces/service.js";
export type {
  ExecAsUserOptions,
  ExecOptions,
  WaitReadyOptions,
  WaitStoppedOptions,
  WorkspaceReadError,
  WorkspacesShape,
} from "./workspaces/service.js";
export * as WorkspacesLayer from "./workspaces/layer.js";
export { Runs } from "./runs/service.js";
export type {
  RunReadError,
  RunsShape,
  StreamOptions as RunStreamOptions,
  TimelineOptions,
  TimelineReadError,
  WaitOptions as RunWaitOptions,
} from "./runs/service.js";
export * as RunsLayer from "./runs/layer.js";
export { Sessions } from "./sessions/service.js";
export type {
  AttachedSession,
  AttachOptions,
  OutputOptions as SessionOutputOptions,
  SessionOutputChunk,
  SessionReadError,
  SessionSignal,
  SessionsShape,
} from "./sessions/service.js";
export * as SessionsLayer from "./sessions/layer.js";
export { Nodes } from "./nodes/service.js";
export type { NodesShape, NodeScopeOptions, PairNodeOptions } from "./nodes/service.js";
export * as NodesLayer from "./nodes/layer.js";

// The composed layers.
export { SealantLayer, SealantLayerNoInfra } from "./sealant-layer.js";
export type { SealantServices } from "./sealant-layer.js";
export { WebSocketConstructorLayer } from "./websocket.js";

// The contract-derived client service, and its layers (`SealantApiClientLayer.layer` over the
// root's `HttpClient`, `.layerFromInternalConfig` over fetch).
export { SealantApiClient } from "./api-client/service.js";
export * as SealantApiClientLayer from "./api-client/layer.js";
export type { ControlPlaneClient } from "./api-client/service.js";

// HTTP retry/timeout middleware policy and Effect-level transient retry combinator.
export {
  CurrentRetryPolicy,
  DEFAULT_HTTP_RETRY_POLICY,
  NO_HTTP_RETRY_POLICY,
  isTransientSdkError,
  retryTransientEffect,
  withHttpRetryMiddleware,
} from "./retry-middleware.js";
export type { HttpRetryPolicy, RetryTransientEffectOptions } from "./retry-middleware.js";

// One operation effect per contract endpoint (wire types in, wire types out).
export * from "./operations.js";

// A person's logins and dotfiles in a workspace, in the facade's public types, acting for
// `ActingOwner` with the caller's `RequestPriority`.
export {
  listWorkspaceCredentials,
  pruneWorkspaceCredentials,
  putWorkspaceCredentials,
  releaseWorkspaceCredentials,
} from "./workspace-credentials.js";
export { applyWorkspaceDotfiles, waitWorkspaceDotfilesBootstrap } from "./apply-dotfiles.js";
export type { WorkspaceDotfilesApplyResult } from "./apply-dotfiles.js";

// A workspace created from the facade's `CreateOptions` (without waiting: `Workspaces.waitReady`
// does) and stopped with its `StopOptions`, and a run's record read whole: its commands, their
// transcript and what was lost. Each acts for `ActingOwner` with the caller's `RequestPriority`.
export { createWorkspace, stopWorkspace } from "./workspace-lifecycle.js";
export type { CreateWorkspaceOptions } from "./workspace-lifecycle.js";
export { runRecordCommands, runRecordLoss, runRecordTranscript } from "./run-record.js";

// The managed runtime the Promise facade runs on.
export { makeSdkRuntime, sdkLayer } from "./runtime.js";
export type { SdkRuntime, SdkServices } from "./runtime.js";

// Trace continuation: the caller's trace an SDK call continues (see `captureCallerTrace`).
export { captureCallerTrace } from "./trace.js";
export type { CallerTrace } from "./trace.js";

// The config the layer/runtime constructors take, and the resolver from the public `SealantConfig`.
export { resolveInternalConfig } from "../internal/config.js";
export type { SealantHostLocalConfig, SealantInternalConfig } from "../internal/config.js";

// The typed contract errors carried on the client's failure channel (workspaces, runs, sessions,
// inference — the groups the operations above call). Re-exported so Effect consumers don't need to
// depend on the contracts package directly to `Effect.catchTag` a failure.
export {
  BudgetExceededError,
  RequestRefusedError,
  SessionBadGatewayError,
  SessionBadRequestError,
  SessionConflictError,
  SessionForbiddenError,
  SessionInternalServerError,
  SessionNotFoundError,
  SessionUnauthorizedError,
  isRateLimitedContractError,
  isRetryableContractError,
  isTransientContractError,
  ConnectedAccountBadRequestError,
  ConnectedAccountConflictError,
  ConnectedAccountInternalServerError,
  ConnectedAccountNotFoundError,
  ConnectedAccountServiceUnavailableError,
  InferenceBadRequestError,
  InferenceConflictError,
  InferenceInternalServerError,
  InferenceNotFoundError,
  InferenceUnavailableError,
  NodeBadRequestError,
  NodeInternalServerError,
  NodeNotFoundError,
  NodeServiceUnavailableError,
  NodeUnauthorizedError,
  RunBadRequestError,
  RunInternalServerError,
  RunNotFoundError,
  UserBadRequestError,
  UserInternalServerError,
  UserNotFoundError,
  WorkspaceBadGatewayError,
  WorkspaceBadRequestError,
  WorkspaceConflictError,
  WorkspaceForbiddenError,
  WorkspaceInternalServerError,
  WorkspaceNotFoundError,
  WorkspaceRuntimeRequirementUnsupportedError,
  WorkspaceServiceUnavailableError,
  WorkspaceUnauthorizedError,
} from "@sealant/api-contracts";
export type {
  CloseNodeTunnelResponse,
  ComputeNodeCapabilitiesWire,
  ComputeNodeRuntimeWire,
  ComputeNodeScopeWire,
  ComputeNodeStatusWire,
  ComputeNodeWire,
  CreateNodePairingResponse,
  DiscardNodePreservationResponse,
  ExportNodePreservationRequest,
  ExportNodePreservationResponse,
  GetNodeTunnelResponse,
  GrantNodeLocalTicketRequest,
  GrantNodeLocalTicketResponse,
  ListNodeTunnelsResponse,
  NodeFenceNoticeOutcome,
  NodeLocalTicketKind,
  NodeLocalTicketSshKey,
  NodePreservationExportFormat,
  NodePreservationId,
  NodeResourceTunnelStatusWire,
  RenewNodeLocalTicketRequest,
  RenewNodeLocalTicketResponse,
  RevokeNodeLocalTicketsRequest,
  RevokeNodeLocalTicketsResponse,
  RevokeNodeResponse,
  RotateNodeTunnelKeysResponse,
  SendNodeFenceNoticeRequest,
  SendNodeFenceNoticeResponse,
} from "@sealant/api-contracts";
