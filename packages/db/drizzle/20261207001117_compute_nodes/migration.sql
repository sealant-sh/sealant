CREATE TABLE "compute_node_pairings" (
	"id" text PRIMARY KEY,
	"owner_user_id" text NOT NULL,
	"organization_id" text,
	"name" text NOT NULL,
	"code_hash" text NOT NULL UNIQUE,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"node_id" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "compute_node_tokens" (
	"id" text PRIMARY KEY,
	"node_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "compute_nodes" (
	"id" text PRIMARY KEY,
	"owner_user_id" text NOT NULL,
	"organization_id" text,
	"name" text NOT NULL,
	"status" text DEFAULT 'offline' NOT NULL,
	"active_connection_id" text,
	"capabilities_json" jsonb,
	"last_seen_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "compute_nodes_status_check" CHECK ("status" in ('online', 'offline', 'revoked')),
	CONSTRAINT "compute_nodes_revoked_consistency" CHECK (("status" = 'revoked') = ("revoked_at" is not null))
);
--> statement-breakpoint
CREATE INDEX "compute_node_pairings_owner_user_id_idx" ON "compute_node_pairings" ("owner_user_id");--> statement-breakpoint
CREATE INDEX "compute_node_tokens_node_id_idx" ON "compute_node_tokens" ("node_id");--> statement-breakpoint
CREATE INDEX "compute_node_tokens_owner_user_id_idx" ON "compute_node_tokens" ("owner_user_id");--> statement-breakpoint
CREATE INDEX "compute_nodes_owner_user_id_idx" ON "compute_nodes" ("owner_user_id");--> statement-breakpoint
ALTER TABLE "compute_node_pairings" ADD CONSTRAINT "compute_node_pairings_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "compute_node_pairings" ADD CONSTRAINT "compute_node_pairings_node_id_compute_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "compute_nodes"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "compute_node_tokens" ADD CONSTRAINT "compute_node_tokens_node_id_compute_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "compute_nodes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "compute_node_tokens" ADD CONSTRAINT "compute_node_tokens_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "compute_nodes" ADD CONSTRAINT "compute_nodes_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "user"("id") ON DELETE CASCADE;
--> statement-breakpoint
-- Internal control-plane bus notifications for paired compute nodes: every API replica severs
-- revoked node sockets (4001) and replaced node sockets (1012) immediately at commit. Never
-- forwarded to `GET /v1/events`.
CREATE FUNCTION sealant_control_plane_event_compute_node_revoked() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM sealant_control_plane_event_notify(jsonb_build_object(
    'type', 'compute_node.revoked',
    'nodeId', NEW.id,
    'ownerUserId', NEW.owner_user_id
  ));
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_compute_node_revoked" AFTER UPDATE OF "revoked_at" ON "compute_nodes"
FOR EACH ROW WHEN (OLD."revoked_at" IS NULL AND NEW."revoked_at" IS NOT NULL)
EXECUTE FUNCTION sealant_control_plane_event_compute_node_revoked();
--> statement-breakpoint
CREATE FUNCTION sealant_control_plane_event_compute_node_connected() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM sealant_control_plane_event_notify(jsonb_build_object(
    'type', 'compute_node.connected',
    'nodeId', NEW.id,
    'ownerUserId', NEW.owner_user_id,
    'connectionId', NEW.active_connection_id
  ));
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_compute_node_connected" AFTER UPDATE OF "active_connection_id" ON "compute_nodes"
FOR EACH ROW WHEN (NEW."active_connection_id" IS NOT NULL AND NEW."active_connection_id" IS DISTINCT FROM OLD."active_connection_id" AND NEW."revoked_at" IS NULL)
EXECUTE FUNCTION sealant_control_plane_event_compute_node_connected();
