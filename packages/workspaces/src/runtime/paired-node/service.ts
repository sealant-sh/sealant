import type { Duplex } from "node:stream";

import { Context, type Effect, type Scope } from "effect";

import type {
  NodeOfflineError,
  NodeOwnershipError,
  NodeStreamClosedError,
} from "../../nodes/index.js";
import type { RuntimeAdapter } from "../runtime-adapter.js";

const PAIRED_RESOURCE_PREFIX = "paired:";
const PAIRED_ENDPOINT_PREFIX = "node://";

export interface ParsedPairedNodeResource {
  readonly nodeId: string;
  readonly localResourceId: string;
}

/**
 * Authoritative persisted workspace owner lookup (e.g. Postgres `workspace_attempts.owner_user_id`),
 * used by unbound worker sweeps so ownership is NEVER inferred from the target node's own owner.
 */
export type PairedNodeOwnerResolver = (input: {
  readonly runId?: string;
  readonly resourceId?: string;
}) => Effect.Effect<string | undefined>;

/** Authoritative persisted runId lookup for a paired-node compound `resourceId`. */
export type PairedNodeRunIdResolver = (
  resourceId: string,
) => Effect.Effect<string | undefined, Error>;

/**
 * Production lifecycle hooks integrating `PairedNodeResourceTunnelManager` into
 * `PairedNodeRuntimeAdapter`'s launch, stop, and recovery flows.
 */
export interface PairedNodeResourceTunnelLifecycle {
  /**
   * Verifies that tunnel prerequisites (custody + gateway host) are available for a linked run
   * BEFORE issuing restart-capable recovery RPCs to the paired node. Unlinked runs succeed.
   */
  readonly checkPrerequisites?: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly expectResources?: boolean;
  }) => Effect.Effect<void, { readonly message: string }>;
  /**
   * Prepares (or re-ensures) the paired-node WireGuard-over-WSS resource tunnel when the run has
   * linked Sealant resources or expects resources (`expectResources: true`, matching Boat's
   * `resources !== "none"` contract). Returns `undefined` when the run expects no resources and
   * has no existing resource link or active tunnel.
   */
  readonly prepareForLaunch: (input: {
    readonly runId: string;
    readonly workspaceId?: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly expectResources?: boolean;
  }) => Effect.Effect<
    | {
        readonly streamId: number;
        readonly keyGeneration: number;
        readonly tunnelCidr: string;
        readonly gatewayIp: string;
        readonly clientIp: string;
        readonly dnsIp: string;
        readonly mtu: number;
        readonly reachSubnet: string;
        readonly aliases: ReadonlyArray<string>;
        readonly gatewayContainerName: string;
      }
    | undefined,
    { readonly message: string }
  >;
  /**
   * Tears down any active paired-node resource tunnel for `runId` (idempotent when none exists),
   * failing if durable `teardown_pending` intent cannot be recorded.
   */
  readonly teardownForStop: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
  }) => Effect.Effect<void, { readonly message: string }>;
}

/** Encodes `(nodeId, localResourceId)` as a restart-safe compound `RuntimeAdapter` resourceId. */
export const formatPairedNodeResourceId = (nodeId: string, localResourceId: string): string =>
  `${PAIRED_RESOURCE_PREFIX}${nodeId}:${localResourceId}`;

/** Parses a compound `paired:<nodeId>:<localResourceId>` resource id, or returns `undefined`. */
export const parsePairedNodeResourceId = (
  resourceId: string,
): ParsedPairedNodeResource | undefined => {
  if (!resourceId.startsWith(PAIRED_RESOURCE_PREFIX)) return undefined;
  const rest = resourceId.slice(PAIRED_RESOURCE_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep === rest.length - 1) return undefined;
  const nodeId = rest.slice(0, sep);
  const localResourceId = rest.slice(sep + 1);
  if (nodeId.length === 0 || localResourceId.length === 0) return undefined;
  return { nodeId, localResourceId };
};

/** Encodes a paired-node control endpoint URI persisted on `workspace_runtime_instances.endpoint`. */
export const formatPairedNodeEndpoint = (nodeId: string, localResourceId: string): string =>
  `${PAIRED_ENDPOINT_PREFIX}${encodeURIComponent(nodeId)}/${encodeURIComponent(localResourceId)}`;

/** Parses a `node://<nodeId>/<localResourceId>` endpoint URI, or returns `undefined`. */
export const parsePairedNodeEndpoint = (endpoint: string): ParsedPairedNodeResource | undefined => {
  if (!endpoint.startsWith(PAIRED_ENDPOINT_PREFIX)) return undefined;
  const rest = endpoint.slice(PAIRED_ENDPOINT_PREFIX.length);
  const sep = rest.indexOf("/");
  if (sep <= 0 || sep === rest.length - 1) return undefined;
  try {
    const nodeId = decodeURIComponent(rest.slice(0, sep));
    const localResourceId = decodeURIComponent(rest.slice(sep + 1));
    if (nodeId.length === 0 || localResourceId.length === 0) return undefined;
    return { nodeId, localResourceId };
  } catch {
    return undefined;
  }
};

export interface PairedNodeControlChannelInput {
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly organizationId?: string | null;
  readonly resourceId: string;
  readonly runId: string;
}

export interface PairedNodeForwardChannelInput {
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly organizationId?: string | null;
  readonly resourceId: string;
  readonly port: number;
  readonly host?: string;
  readonly protocol?: "tcp" | "udp";
}

export interface PairedNodeRuntimeAdapterService {
  /**
   * General `RuntimeAdapter` (`id: "paired-node"`, `keepsRemains: true`) implementing `launch`,
   * two-phase `stop`, `inspect`, `recover`, `locate`, and `watchExits` over `NodeWssHub`.
   */
  readonly adapter: RuntimeAdapter;
  /**
   * Returns a `RuntimeAdapter` strictly bound to `ownerUserId`: every call enforces
   * `ownerUserId === node.ownerUserId` fail-closed before touching the paired node.
   */
  readonly forOwner: (ownerUserId: string) => RuntimeAdapter;
  /**
   * Opens a scoped bidirectional `Duplex` carrying `sealantd`'s control stream over `NodeWssHub`.
   * Enforces strict node ownership fail-closed.
   */
  readonly openControlChannel: (
    input: PairedNodeControlChannelInput,
  ) => Effect.Effect<
    Duplex,
    NodeOfflineError | NodeOwnershipError | NodeStreamClosedError,
    Scope.Scope
  >;
  /**
   * Opens a scoped bidirectional `Duplex` forwarding a workspace port over `NodeWssHub`.
   * Enforces strict node ownership fail-closed.
   */
  readonly openForwardChannel: (
    input: PairedNodeForwardChannelInput,
  ) => Effect.Effect<
    Duplex,
    NodeOfflineError | NodeOwnershipError | NodeStreamClosedError,
    Scope.Scope
  >;
}

export class PairedNodeRuntimeAdapter extends Context.Service<
  PairedNodeRuntimeAdapter,
  PairedNodeRuntimeAdapterService
>()("@sealant/workspaces/runtime/paired-node/PairedNodeRuntimeAdapter") {}
