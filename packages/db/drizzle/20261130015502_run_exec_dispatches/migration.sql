-- A run the worker executes has its execution waiting here from the transaction that creates the
-- run until the run settles (`runExecDispatches` in schema/control-plane.ts). Before this, the run
-- was committed first and its queue message published after: a publish that failed left a `queued`
-- run with nothing behind it, which an idempotent retry then answered as `queued` forever, and a
-- worker that died mid-run left it `running` forever. The queue message now only wakes a worker.
--
-- `payload` holds the command and its arguments while nothing has started: the claim that starts
-- the run clears it, so arguments are kept no longer than the queue's job rows kept them.
CREATE TABLE "run_exec_dispatches" (
	"run_id" text PRIMARY KEY,
	"kind" text NOT NULL,
	"payload" jsonb,
	"trace" jsonb,
	"claimed_by" text,
	"claimed_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"woken_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "run_exec_dispatches_claim_shape" CHECK (("claimed_by" is null and "claimed_at" is null and "lease_expires_at" is null and "payload" is not null)
        or ("claimed_by" is not null and "claimed_at" is not null and "lease_expires_at" is not null and "payload" is null))
);
--> statement-breakpoint
CREATE INDEX "run_exec_dispatches_unclaimed_idx" ON "run_exec_dispatches" ("woken_at") WHERE "claimed_by" is null;--> statement-breakpoint
CREATE INDEX "run_exec_dispatches_lease_idx" ON "run_exec_dispatches" ("lease_expires_at") WHERE "claimed_by" is not null;--> statement-breakpoint
ALTER TABLE "run_exec_dispatches" ADD CONSTRAINT "run_exec_dispatches_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;