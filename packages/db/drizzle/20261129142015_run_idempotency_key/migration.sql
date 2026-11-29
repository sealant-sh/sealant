-- A run remembers the idempotency key of the create that made it (`RunOptions.idempotencyKey`, the
-- `idempotency-key` header on `POST /v1/runs`): a repeated create of the same owner with the same key
-- answers that run instead of starting another. Existing runs have none, and NULLs never collide.
ALTER TABLE "runs" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "runs_owner_idempotency_key_idx" ON "runs" ("owner_user_id","idempotency_key");
