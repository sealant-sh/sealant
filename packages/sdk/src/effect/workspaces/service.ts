/**
 * `Workspaces`: a workspace's lifecycle and commands as Effects, in the contract's own wire types.
 * Every call acts for `ActingOwner` (else the configured owner), which it puts in the request, so
 * a caller never passes `ownerUserId`.
 */
import type {
  BindWorkspaceRequest,
  CreateWorkspaceRequest,
  CreateWorkspaceResponse,
  ExecWorkspaceSyncResponse,
  ListWorkspacesQuery,
  ListWorkspacesResponse,
  RestartWorkspaceRequest,
  RestartWorkspaceResponse,
  Run,
  RunCommandWire,
  StopWorkspaceRequest,
  StopWorkspaceResponse,
  WorkspaceBinds,
  WorkspaceDetails,
  WorkspaceProcessUser,
} from "@sealant/api-contracts";
import { Context, type Duration, type Effect, type Stream } from "effect";

import type { EndpointError } from "../endpoint.js";
import type {
  SealantTransportError,
  SealantWaitTimeoutError,
  WorkspaceSettledError,
} from "../errors.js";

/** A request with its owner filled in by the call. */
type Owned<T> = Omit<T, "ownerUserId">;

/** What `exec` and `execSync` run, in order, as one recorded run. */
export interface ExecOptions {
  readonly commands: ReadonlyArray<RunCommandWire>;
}

/** `ExecOptions` with every command run as `user` (see `workspaceProcessUserSchema`). */
export interface ExecAsUserOptions extends ExecOptions {
  readonly user: WorkspaceProcessUser;
}

export interface WaitReadyOptions {
  /** How long the launch may spend queued and booting. Default 10 minutes. */
  readonly readyTimeout?: Duration.Input | undefined;
  /**
   * How long its image build may take. Default: no bound, but a build that stops reporting
   * progress is still given up on.
   */
  readonly imageBuildTimeout?: Duration.Input | undefined;
}

export interface WaitStoppedOptions {
  /** How long to wait for the runtime to go. Default 1 minute. */
  readonly timeout?: Duration.Input | undefined;
}

/** A read of the workspace failed: its endpoint's errors, retries already spent on transient ones. */
export type WorkspaceReadError = EndpointError<"workspaces", "getWorkspace">;

export interface WorkspacesShape {
  readonly create: (
    request: Owned<CreateWorkspaceRequest>,
    options?: { readonly idempotencyKey?: string | undefined },
  ) => Effect.Effect<CreateWorkspaceResponse, EndpointError<"workspaces", "createWorkspace">>;
  readonly get: (workspaceId: string) => Effect.Effect<WorkspaceDetails, WorkspaceReadError>;
  readonly list: (
    query?: Owned<ListWorkspacesQuery>,
  ) => Effect.Effect<ListWorkspacesResponse, EndpointError<"workspaces", "listWorkspaces">>;
  /** Asks the control plane to stop the workspace; `waitStopped` observes the runtime go. */
  readonly stop: (
    workspaceId: string,
    request?: Owned<StopWorkspaceRequest>,
  ) => Effect.Effect<StopWorkspaceResponse, EndpointError<"workspaces", "stopWorkspace">>;
  /** Relaunches the workspace into a fresh runtime. */
  readonly restart: (
    workspaceId: string,
    request?: Owned<RestartWorkspaceRequest>,
  ) => Effect.Effect<RestartWorkspaceResponse, EndpointError<"workspaces", "restartWorkspace">>;
  readonly bind: (
    workspaceId: string,
    request: Owned<BindWorkspaceRequest>,
  ) => Effect.Effect<WorkspaceBinds, EndpointError<"workspaces", "bindWorkspace">>;
  /** Queues the commands as one run, and answers with it at once; `Runs.wait` settles it. */
  readonly exec: (
    workspaceId: string,
    options: ExecOptions,
  ) => Effect.Effect<Run, EndpointError<"workspaces", "execWorkspace">>;
  readonly execAsUser: (
    workspaceId: string,
    options: ExecAsUserOptions,
  ) => Effect.Effect<Run, EndpointError<"workspaces", "execWorkspaceAsUser">>;
  /**
   * Runs the commands in the request and answers once the run settled: the run, and each started
   * command's exit code and the first 64 KiB of its stdout and stderr. One HTTP call. For short
   * commands; a nonzero exit is data, not a failure.
   */
  readonly execSync: (
    workspaceId: string,
    options: ExecOptions,
  ) => Effect.Effect<ExecWorkspaceSyncResponse, EndpointError<"workspaces", "execWorkspaceSync">>;
  readonly execSyncAsUser: (
    workspaceId: string,
    options: ExecAsUserOptions,
  ) => Effect.Effect<
    ExecWorkspaceSyncResponse,
    EndpointError<"workspaces", "execWorkspaceSyncAsUser">
  >;
  /**
   * Waits until the workspace is ready, woken by its events. Fails with `WorkspaceSettledError`
   * when it settles where it never will be, and `SealantWaitTimeoutError` when a bound runs out.
   */
  readonly waitReady: (
    workspaceId: string,
    options?: WaitReadyOptions,
  ) => Effect.Effect<
    WorkspaceDetails,
    WorkspaceReadError | WorkspaceSettledError | SealantWaitTimeoutError
  >;
  /**
   * Waits until no runtime of the workspace is left (stopped, cancelled, failed with no runtime,
   * or retained for recovery), and answers with what was read. Asks for nothing: `stop` does.
   */
  readonly waitStopped: (
    workspaceId: string,
    options?: WaitStoppedOptions,
  ) => Effect.Effect<WorkspaceDetails, WorkspaceReadError | SealantWaitTimeoutError>;
  /**
   * The workspace each time its status or launch phase moves, read when its events say it
   * changed, starting with how it is now. Ends once it is ready or settled.
   */
  readonly changes: (
    workspaceId: string,
  ) => Stream.Stream<WorkspaceDetails, WorkspaceReadError | SealantTransportError>;
}

export class Workspaces extends Context.Service<Workspaces, WorkspacesShape>()(
  "@sealant/sdk/effect/workspaces/Workspaces",
) {}
