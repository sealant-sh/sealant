import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { user } from "./auth.js";

/** Observed connection and revocation states for a paired personal compute node (ADR 0030). */
export const computeNodeStatusValues = ["online", "offline", "revoked"] as const;
export type ComputeNodeStatus = (typeof computeNodeStatusValues)[number];

/** Local Docker-managed runtimes a paired compute node may advertise and execute. */
export const computeNodeRuntimeValues = ["docker", "host-vm"] as const;
export type ComputeNodeRuntime = (typeof computeNodeRuntimeValues)[number];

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
    check("compute_nodes_status_check", sql`${table.status} in ('online', 'offline', 'revoked')`),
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
  (table) => [index("compute_node_pairings_owner_user_id_idx").on(table.ownerUserId)],
);

export type ComputeNode = typeof computeNodes.$inferSelect;
export type NewComputeNode = typeof computeNodes.$inferInsert;
export type ComputeNodeToken = typeof computeNodeTokens.$inferSelect;
export type NewComputeNodeToken = typeof computeNodeTokens.$inferInsert;
export type ComputeNodePairing = typeof computeNodePairings.$inferSelect;
export type NewComputeNodePairing = typeof computeNodePairings.$inferInsert;
