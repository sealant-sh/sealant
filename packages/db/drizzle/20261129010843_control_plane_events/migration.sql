-- Control-plane events (`GET /v1/events`): every lifecycle change of a workspace, run or session
-- is sent on the `sealant_control_plane_events` channel, so a caller waiting on one wakes instead
-- of polling. The triggers send them, so no writer (the API, the worker, a sweep) can forget to.
--
-- A NOTIFY sent in a transaction is delivered at its COMMIT and dropped on ROLLBACK. Each payload
-- is a pointer of a few hundred bytes (ids, the owner, a status), far below the 8000-byte limit,
-- and never carries output or secrets. Each trigger fires only when the status it reports changes:
-- an update that leaves it alone sends nothing.
--
-- A workspace's reported status is resolved from its workspace row, its launch attempt, the
-- attempt's image build, its runtime instance and its capture drain, so a change to any of them
-- sends `workspace.status` for the workspace the attempt is linked to (`workspace_run_links`).

-- The one place a payload is shaped: the event, with when it was written, nulls left out.
CREATE FUNCTION sealant_control_plane_event_notify(event jsonb) RETURNS void
LANGUAGE sql AS $$
  SELECT pg_notify(
    'sealant_control_plane_events',
    jsonb_strip_nulls(
      event || jsonb_build_object(
        'updatedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
    )::text
  )
$$;
--> statement-breakpoint
CREATE FUNCTION sealant_control_plane_event_workspace() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM sealant_control_plane_event_notify(jsonb_build_object(
    'type', 'workspace.status',
    'workspaceId', NEW.id,
    'ownerUserId', NEW.owner_user_id
  ));
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- For a row keyed by its launch attempt: TG_ARGV[0] names the column holding the attempt's id.
CREATE FUNCTION sealant_control_plane_event_workspace_of_attempt() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  attempt_id text := to_jsonb(NEW) ->> TG_ARGV[0];
BEGIN
  IF attempt_id IS NOT NULL THEN
    PERFORM sealant_control_plane_event_notify(jsonb_build_object(
      'type', 'workspace.status',
      'workspaceId', w.id,
      'ownerUserId', w.owner_user_id
    ))
    FROM workspace_run_links l
    JOIN workspaces w ON w.id = l.workspace_id
    WHERE l.run_id = attempt_id;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION sealant_control_plane_event_run() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM sealant_control_plane_event_notify(jsonb_build_object(
    'type', 'run.status',
    'runId', NEW.id,
    'workspaceId', NEW.workspace_id,
    'ownerUserId', NEW.owner_user_id,
    'status', NEW.status
  ));
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION sealant_control_plane_event_session() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM sealant_control_plane_event_notify(jsonb_build_object(
    'type', 'session.status',
    'sessionId', NEW.id,
    'runId', NEW.run_id,
    'workspaceId', NEW.workspace_id,
    'ownerUserId', NEW.owner_user_id,
    'status', NEW.status,
    'exitCode', NEW.exit_code
  ));
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_insert" AFTER INSERT ON "workspaces"
FOR EACH ROW EXECUTE FUNCTION sealant_control_plane_event_workspace();
--> statement-breakpoint
-- `latest_run_id` moves when a restart links a new attempt, whose status the workspace then reports.
CREATE TRIGGER "control_plane_event_status" AFTER UPDATE OF "status", "latest_run_id" ON "workspaces"
FOR EACH ROW
WHEN (OLD."status" IS DISTINCT FROM NEW."status" OR OLD."latest_run_id" IS DISTINCT FROM NEW."latest_run_id")
EXECUTE FUNCTION sealant_control_plane_event_workspace();
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_insert" AFTER INSERT ON "workspace_run_links"
FOR EACH ROW EXECUTE FUNCTION sealant_control_plane_event_workspace_of_attempt('run_id');
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_status" AFTER UPDATE OF "status" ON "workspace_attempts"
FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status")
EXECUTE FUNCTION sealant_control_plane_event_workspace_of_attempt('id');
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_insert" AFTER INSERT ON "oci_image_build_jobs"
FOR EACH ROW EXECUTE FUNCTION sealant_control_plane_event_workspace_of_attempt('run_id');
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_status" AFTER UPDATE OF "status" ON "oci_image_build_jobs"
FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status")
EXECUTE FUNCTION sealant_control_plane_event_workspace_of_attempt('run_id');
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_insert" AFTER INSERT ON "workspace_runtime_instances"
FOR EACH ROW EXECUTE FUNCTION sealant_control_plane_event_workspace_of_attempt('run_id');
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_status" AFTER UPDATE OF "status" ON "workspace_runtime_instances"
FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status")
EXECUTE FUNCTION sealant_control_plane_event_workspace_of_attempt('run_id');
--> statement-breakpoint
-- A capture drain's state decides whether a stopping workspace reads `retained`.
CREATE TRIGGER "control_plane_event_insert" AFTER INSERT ON "workspace_capture_drains"
FOR EACH ROW EXECUTE FUNCTION sealant_control_plane_event_workspace_of_attempt('run_id');
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_status" AFTER UPDATE OF "state" ON "workspace_capture_drains"
FOR EACH ROW WHEN (OLD."state" IS DISTINCT FROM NEW."state")
EXECUTE FUNCTION sealant_control_plane_event_workspace_of_attempt('run_id');
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_insert" AFTER INSERT ON "runs"
FOR EACH ROW EXECUTE FUNCTION sealant_control_plane_event_run();
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_status" AFTER UPDATE OF "status" ON "runs"
FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status")
EXECUTE FUNCTION sealant_control_plane_event_run();
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_insert" AFTER INSERT ON "workspace_sessions"
FOR EACH ROW EXECUTE FUNCTION sealant_control_plane_event_session();
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_status" AFTER UPDATE OF "status" ON "workspace_sessions"
FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status")
EXECUTE FUNCTION sealant_control_plane_event_session();
