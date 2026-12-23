ALTER TABLE "compute_node_pairings" ADD COLUMN "scope" text DEFAULT 'personal' NOT NULL;--> statement-breakpoint
ALTER TABLE "compute_nodes" ADD COLUMN "scope" text DEFAULT 'personal' NOT NULL;--> statement-breakpoint
CREATE INDEX "compute_nodes_org_scope_idx" ON "compute_nodes" ("organization_id","scope");--> statement-breakpoint
ALTER TABLE "compute_node_pairings" ADD CONSTRAINT "compute_node_pairings_scope_check" CHECK ("scope" in ('personal', 'organization'));--> statement-breakpoint
ALTER TABLE "compute_node_pairings" ADD CONSTRAINT "compute_node_pairings_org_scope_consistency" CHECK (("scope" <> 'organization') or ("organization_id" is not null));--> statement-breakpoint
ALTER TABLE "compute_nodes" ADD CONSTRAINT "compute_nodes_scope_check" CHECK ("scope" in ('personal', 'organization'));--> statement-breakpoint
ALTER TABLE "compute_nodes" ADD CONSTRAINT "compute_nodes_org_scope_consistency" CHECK (("scope" <> 'organization') or ("organization_id" is not null));