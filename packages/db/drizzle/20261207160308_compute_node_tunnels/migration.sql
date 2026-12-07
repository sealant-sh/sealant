CREATE TABLE "compute_node_tunnels" (
	"run_id" text PRIMARY KEY,
	"node_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"reservation_id" text NOT NULL UNIQUE,
	"stream_id" integer NOT NULL,
	"key_generation" integer DEFAULT 1 NOT NULL,
	"reach_subnet" text NOT NULL,
	"aliases_json" jsonb NOT NULL,
	"peer_acked_aliases_json" jsonb,
	"gateway_host_id" text DEFAULT 'default' NOT NULL,
	"gateway_host" text NOT NULL,
	"gateway_port" integer NOT NULL,
	"gateway_public_key" text NOT NULL,
	"client_public_key" text NOT NULL,
	"sealed_keys" text NOT NULL,
	"pending_key_generation" integer,
	"pending_gateway_public_key" text,
	"pending_client_public_key" text,
	"pending_sealed_keys" text,
	"state" text DEFAULT 'preparing' NOT NULL,
	"prepare_lease_until" timestamp with time zone,
	"gateway_removed_at" timestamp with time zone,
	"peer_torn_down_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"rotated_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "compute_node_tunnels_state_check" CHECK ("state" in ('preparing', 'active', 'teardown_pending', 'closed')),
	CONSTRAINT "compute_node_tunnels_pending_consistency" CHECK (("pending_key_generation" is null and "pending_gateway_public_key" is null and "pending_client_public_key" is null and "pending_sealed_keys" is null) or ("pending_key_generation" is not null and "pending_gateway_public_key" is not null and "pending_client_public_key" is not null and "pending_sealed_keys" is not null)),
	CONSTRAINT "compute_node_tunnels_closed_consistency" CHECK (("state" <> 'closed') or ("gateway_removed_at" is not null and "peer_torn_down_at" is not null and "closed_at" is not null))
);
--> statement-breakpoint
CREATE INDEX "compute_node_tunnels_node_state_idx" ON "compute_node_tunnels" ("node_id","state");--> statement-breakpoint
CREATE INDEX "compute_node_tunnels_owner_node_idx" ON "compute_node_tunnels" ("owner_user_id","node_id");--> statement-breakpoint
CREATE INDEX "compute_node_tunnels_workspace_state_idx" ON "compute_node_tunnels" ("workspace_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "compute_node_tunnels_node_stream_live_idx" ON "compute_node_tunnels" ("node_id","stream_id") WHERE "state" <> 'closed';--> statement-breakpoint
CREATE UNIQUE INDEX "compute_node_tunnels_host_port_live_idx" ON "compute_node_tunnels" ("gateway_host_id","gateway_port") WHERE "state" <> 'closed';--> statement-breakpoint
ALTER TABLE "compute_node_tunnels" ADD CONSTRAINT "compute_node_tunnels_node_id_compute_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "compute_nodes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "compute_node_tunnels" ADD CONSTRAINT "compute_node_tunnels_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "user"("id") ON DELETE CASCADE;