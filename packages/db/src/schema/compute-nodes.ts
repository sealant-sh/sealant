import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth.js";

/** Observed connection and revocation states for a paired personal compute node (ADR 0030). */
export const computeNodeStatusValues = ["online", "offline", "revoked"] as const;
export type ComputeNodeStatus = (typeof computeNodeStatusValues)[number];

/** Local Docker-managed runtimes a paired compute node may advertise and execute. */
export const computeNodeRuntimeValues = ["docker", "host-vm"] as const;
export type ComputeNodeRuntime = (typeof computeNodeRuntimeValues)[number];

/** Who may schedule Cloud sessions on a paired compute node (`personal` vs `organization`). */
export const computeNodeScopeValues = ["personal", "organization"] as const;
export type ComputeNodeScope = (typeof computeNodeScopeValues)[number];

/** Capabilities advertised by a paired compute node on connect and heartbeat. */
export interface ComputeNodeCapabilitiesRecord {
  readonly runtimes: readonly ComputeNodeRuntime[];
  readonly os: string;
  readonly arch: string;
  readonly cpuCount: number;
  readonly memoryBytes: number;
  readonly diskFreeBytes: number;
  readonly cachedImageDigests: readonly string[];
  readonly nodeAgentVersion: string;
  /** Live available memory in bytes (`MemAvailable` on Linux, free+inactive on macOS). */
  readonly memoryAvailableBytes?: number;
  /** 1-minute OS CPU load average (`os.loadavg()[0]`). */
  readonly cpuLoad1m?: number;
  /** Workspaces currently running on this node. */
  readonly activeWorkspaces?: number;
  /** Operator or auto-computed maximum concurrent workspaces on this node. */
  readonly maxWorkspaces?: number;
  /** When true, the node accepts no new placements while existing workspaces finish. */
  readonly draining?: boolean;
}

/**
 * A personal machine paired to one owner for local workspace execution (`mend node`, ADR 0030).
 * Strictly owner-scoped: `ownerUserId` is the only principal allowed to schedule work on it.
 */
export const computeNodes = pgTable(
  "compute_nodes",
  {
    id: text().primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scope: text().$type<ComputeNodeScope>().notNull().default("personal"),
    organizationId: text("organization_id"),
    name: text().notNull(),
    status: text().$type<ComputeNodeStatus>().notNull().default("offline"),
    activeConnectionId: text("active_connection_id"),
    capabilitiesJson: jsonb("capabilities_json").$type<ComputeNodeCapabilitiesRecord | null>(),
    lastSeenAt: timestamp("last_seen_at", { mode: "date", withTimezone: true }),
    revokedAt: timestamp("revoked_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    index("compute_nodes_owner_user_id_idx").on(table.ownerUserId),
    index("compute_nodes_org_scope_idx").on(table.organizationId, table.scope),
    check("compute_nodes_status_check", sql`${table.status} in ('online', 'offline', 'revoked')`),
    check("compute_nodes_scope_check", sql`${table.scope} in ('personal', 'organization')`),
    check(
      "compute_nodes_org_scope_consistency",
      sql`(${table.scope} <> 'organization') or (${table.organizationId} is not null)`,
    ),
    check(
      "compute_nodes_revoked_consistency",
      sql`(${table.status} = 'revoked') = (${table.revokedAt} is not null)`,
    ),
  ],
);

/**
 * Revocable bearer credentials for paired compute nodes.
 * Stores only `sha256(token)` hex; the plaintext bearer is returned once at pairing exchange.
 */
export const computeNodeTokens = pgTable(
  "compute_node_tokens",
  {
    id: text().primaryKey(),
    nodeId: text("node_id")
      .notNull()
      .references(() => computeNodes.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }),
    revokedAt: timestamp("revoked_at", { mode: "date", withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    index("compute_node_tokens_node_id_idx").on(table.nodeId),
    index("compute_node_tokens_owner_user_id_idx").on(table.ownerUserId),
  ],
);

/**
 * Short-lived, single-use pairing codes minted by an authenticated owner and exchanged once by
 * `mend node pair`. Stores only `sha256(code)` hex.
 */
export const computeNodePairings = pgTable(
  "compute_node_pairings",
  {
    id: text().primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scope: text().$type<ComputeNodeScope>().notNull().default("personal"),
    organizationId: text("organization_id"),
    name: text().notNull(),
    codeHash: text("code_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { mode: "date", withTimezone: true }),
    revokedAt: timestamp("revoked_at", { mode: "date", withTimezone: true }),
    nodeId: text("node_id").references(() => computeNodes.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    index("compute_node_pairings_owner_user_id_idx").on(table.ownerUserId),
    check("compute_node_pairings_scope_check", sql`${table.scope} in ('personal', 'organization')`),
    check(
      "compute_node_pairings_org_scope_consistency",
      sql`(${table.scope} <> 'organization') or (${table.organizationId} is not null)`,
    ),
  ],
);

/** Durable lifecycle state of a paired-node WireGuard-over-WSS resource tunnel (ADR 0030, SLNT-1585). */
export const computeNodeTunnelStateValues = [
  "preparing",
  "active",
  "teardown_pending",
  "closed",
] as const;
export type ComputeNodeTunnelState = (typeof computeNodeTunnelStateValues)[number];

/**
 * Durable sealed key custody and routing state for a paired-node resource tunnel.
 * Shared across API and Worker replicas so launches, listings, dual-side key rotations,
 * offline teardown retries, and revocation sweeps survive restarts and cross-process hops.
 */
export const computeNodeTunnels = pgTable(
  "compute_node_tunnels",
  {
    runId: text("run_id").primaryKey(),
    nodeId: text("node_id")
      .notNull()
      .references(() => computeNodes.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Immutable workspace identity persisted for gateway removal independent of live links. */
    workspaceId: text("workspace_id").notNull(),
    reservationId: text("reservation_id").notNull().unique(),
    streamId: integer("stream_id").notNull(),
    keyGeneration: integer("key_generation").notNull().default(1),
    reachSubnet: text("reach_subnet").notNull(),
    aliasesJson: jsonb("aliases_json").$type<readonly string[]>().notNull(),
    /** Last alias set confirmed acknowledged by the paired PC (`null` until peer acks). */
    peerAckedAliasesJson: jsonb("peer_acked_aliases_json").$type<readonly string[] | null>(),
    /** Logical gateway host identifier used to scope collision-free host UDP port allocation. */
    gatewayHostId: text("gateway_host_id").notNull().default("default"),
    gatewayHost: text("gateway_host").notNull(),
    gatewayPort: integer("gateway_port").notNull(),
    gatewayPublicKey: text("gateway_public_key").notNull(),
    clientPublicKey: text("client_public_key").notNull(),
    /** Encrypted gateway + client private keys sealed via `CredentialCipher` (never plaintext). */
    sealedKeys: text("sealed_keys").notNull(),
    /** Pending rotation generation retained until both server gateway and paired PC ack. */
    pendingKeyGeneration: integer("pending_key_generation"),
    pendingGatewayPublicKey: text("pending_gateway_public_key"),
    pendingClientPublicKey: text("pending_client_public_key"),
    pendingSealedKeys: text("pending_sealed_keys"),
    state: text("state").$type<ComputeNodeTunnelState>().notNull().default("preparing"),
    /** Expiring lease protecting an in-flight `preparing` row from concurrent sweep reclamation. */
    prepareLeaseUntil: timestamp("prepare_lease_until", { mode: "date", withTimezone: true }),
    /** Set only once server-side Docker gateway removal is verified complete. */
    gatewayRemovedAt: timestamp("gateway_removed_at", { mode: "date", withTimezone: true }),
    /** Set only once PC confirms `tornDown: true` or the node is permanently revoked. */
    peerTornDownAt: timestamp("peer_torn_down_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    rotatedAt: timestamp("rotated_at", { mode: "date", withTimezone: true }),
    closedAt: timestamp("closed_at", { mode: "date", withTimezone: true }),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    index("compute_node_tunnels_node_state_idx").on(table.nodeId, table.state),
    index("compute_node_tunnels_owner_node_idx").on(table.ownerUserId, table.nodeId),
    index("compute_node_tunnels_workspace_state_idx").on(table.workspaceId, table.state),
    uniqueIndex("compute_node_tunnels_node_stream_live_idx")
      .on(table.nodeId, table.streamId)
      .where(sql`${table.state} <> 'closed'`),
    uniqueIndex("compute_node_tunnels_host_port_live_idx")
      .on(table.gatewayHostId, table.gatewayPort)
      .where(sql`${table.state} <> 'closed'`),
    check(
      "compute_node_tunnels_state_check",
      sql`${table.state} in ('preparing', 'active', 'teardown_pending', 'closed')`,
    ),
    check(
      "compute_node_tunnels_pending_consistency",
      sql`(${table.pendingKeyGeneration} is null and ${table.pendingGatewayPublicKey} is null and ${table.pendingClientPublicKey} is null and ${table.pendingSealedKeys} is null) or (${table.pendingKeyGeneration} is not null and ${table.pendingGatewayPublicKey} is not null and ${table.pendingClientPublicKey} is not null and ${table.pendingSealedKeys} is not null)`,
    ),
    check(
      "compute_node_tunnels_closed_consistency",
      sql`(${table.state} <> 'closed') or (${table.gatewayRemovedAt} is not null and ${table.peerTornDownAt} is not null and ${table.closedAt} is not null)`,
    ),
  ],
);

export type ComputeNode = typeof computeNodes.$inferSelect;
export type NewComputeNode = typeof computeNodes.$inferInsert;
export type ComputeNodeToken = typeof computeNodeTokens.$inferSelect;
export type NewComputeNodeToken = typeof computeNodeTokens.$inferInsert;
export type ComputeNodePairing = typeof computeNodePairings.$inferSelect;
export type NewComputeNodePairing = typeof computeNodePairings.$inferInsert;
export type ComputeNodeTunnel = typeof computeNodeTunnels.$inferSelect;
export type NewComputeNodeTunnel = typeof computeNodeTunnels.$inferInsert;
