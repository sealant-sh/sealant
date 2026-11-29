-- Interactive runs are recorded by whichever telemetry worker holds the run's lease: the worker
-- claims a row here before it connects to the run's runtime, renews it while it records, and
-- deletes it when it stops. A claim takes the row when it is missing, expired or the claimant's own,
-- so of several workers one records a run, and a worker that died stops holding it at expiry.
CREATE TABLE "telemetry_ingest_leases" (
	"run_id" text PRIMARY KEY,
	"lease_owner" text NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "telemetry_ingest_leases" ADD CONSTRAINT "telemetry_ingest_leases_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;

--> statement-breakpoint
-- `run.recording` (control-plane events, `GET /v1/events`): a run's record started, sent when a
-- recorder opens the run's epoch for a runtime. Session creation waits for it before it opens the
-- PTY, so the record holds the session's output from its first byte. The epoch's insert is a no-op
-- when the epoch exists (a recorder reconnecting), so this sends once per run and runtime.
CREATE FUNCTION sealant_control_plane_event_run_recording() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM sealant_control_plane_event_notify(jsonb_build_object(
    'type', 'run.recording',
    'runId', r.id,
    'workspaceId', r.workspace_id,
    'ownerUserId', r.owner_user_id
  ))
  FROM runs r
  WHERE r.id = NEW.run_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_recording" AFTER INSERT ON "telemetry_run_epochs"
FOR EACH ROW EXECUTE FUNCTION sealant_control_plane_event_run_recording();
