-- An access token's revocation is sent on the control-plane events channel as
-- `access_token.revoked`, so every API process ends the attach sockets and output streams it holds
-- open on that token at once, not only at their next standing recheck. The event is internal: the
-- bus never forwards it to `GET /v1/events`. It carries the token's id and owner, never its hash.
CREATE FUNCTION sealant_control_plane_event_access_token_revoked() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM sealant_control_plane_event_notify(jsonb_build_object(
    'type', 'access_token.revoked',
    'tokenId', NEW.id,
    'ownerUserId', NEW.owner_user_id
  ));
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "control_plane_event_revoked" AFTER UPDATE OF "revoked_at" ON "access_tokens"
FOR EACH ROW WHEN (OLD."revoked_at" IS NULL AND NEW."revoked_at" IS NOT NULL)
EXECUTE FUNCTION sealant_control_plane_event_access_token_revoked();
