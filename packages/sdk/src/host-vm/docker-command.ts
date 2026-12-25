/**
 * The seams every host VM module drives Docker through: the `docker` CLI runner, the subnet pool a
 * workspace's networks are carved from, and the registry mirrors that join a proxy's network.
 * Callers supply them: sealant's worker backs the pool with Postgres, a paired computer with its
 * own state directory.
 */
import { type Effect, Schema } from "effect";

export interface DockerCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface DockerCommandOptions {
  /**
   * Piped to the child's stdin (used for credential file injection so secret bytes never appear
   * in argv or `docker inspect`).
   */
  readonly input?: string;
  /** Kill the command and fail once it has run this long. Unset: no bound. */
  readonly timeoutMs?: number;
  /**
   * Kill the command and fail once this aborts: the caller gave the call up (its fiber was
   * interrupted, an `Effect.tryPromise` passes its signal), and a `docker` child must not outlive
   * it.
   */
  readonly signal?: AbortSignal;
}

/** Runs `command` (always `docker`) and resolves with its output; rejects on a non-zero exit. */
export type DockerCommandRunner = (
  command: string,
  args: Array<string>,
  options?: DockerCommandOptions,
) => Promise<DockerCommandResult>;

/** A workspace egress network's subnet could not be allocated or released. */
export class WorkspaceSubnetError extends Schema.TaggedError<WorkspaceSubnetError>()(
  "WorkspaceSubnetError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/** The pool a workspace's networks take their subnets from, by network name. */
export interface DockerWorkspaceSubnets {
  /** The network's subnet: the one it already holds, or a free one. Fails when none is free. */
  readonly allocate: (input: {
    readonly name: string;
    readonly owner: string;
  }) => Effect.Effect<string, WorkspaceSubnetError>;
  /** Idempotent: releasing a name that holds nothing does nothing. */
  readonly release: (name: string) => Effect.Effect<void, WorkspaceSubnetError>;
}

/** A container that joins each workspace's egress network, under the host names it serves. */
export interface WorkspaceMirrorContainer {
  readonly container: string;
  readonly aliases: ReadonlyArray<string>;
}

/** `docker network connect` of one mirror container, under each of its aliases. */
export const mirrorConnectArgv = (
  network: string,
  mirror: WorkspaceMirrorContainer,
): ReadonlyArray<string> => [
  "network",
  "connect",
  ...mirror.aliases.flatMap((alias) => ["--alias", alias]),
  network,
  mirror.container,
];
