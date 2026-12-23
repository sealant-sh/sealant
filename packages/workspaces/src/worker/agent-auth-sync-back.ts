import {
  CODEX_COPY_REFRESH_TOKEN,
  parseAgentAuthJson,
  parseAgentAuthPayload,
  sha256Hex,
  type AgentAuthProvider,
  type CredentialCipherService,
} from "@sealant/credentials";
import { ConnectedAccountRepo, ConnectedAccountSyncRepo } from "@sealant/db";
import { Clock, Effect } from "effect";

interface Observation {
  readonly connectedAccountId: string;
  readonly observedAuthJson: string;
  readonly credentialCipher: CredentialCipherService;
  readonly sourceRevision: number;
}

/** Only a file read from a worker's private CLI home can replace the claimed login. */
export const agentAuthPersistence = (provider: AgentAuthProvider) =>
  Effect.fn("sealant.credential.save_refreshed_login", {
    attributes: { "sealant.credential.provider": provider },
  })(function* (input: Observation) {
    const parsed = parseAgentAuthJson(provider, input.observedAuthJson);
    if (!parsed.valid) return "skipped-invalid-file" as const;
    if (parsed.entry.refresh === CODEX_COPY_REFRESH_TOKEN) return "skipped-copy" as const;
    const now = yield* Clock.currentTimeMillis;
    if (parsed.entry.expires <= now || parsed.entry.expires > now + 30 * 86_400_000)
      return "skipped-implausible-expiry" as const;

    const account = yield* (yield* ConnectedAccountRepo).getById(input.connectedAccountId);
    if (
      !account ||
      account.archivedAt !== null ||
      account.status !== "active" ||
      account.provider !== provider ||
      account.kind !== `${provider}-auth-json` ||
      account.credentialRevision !== input.sourceRevision
    )
      return "skipped-superseded" as const;

    const plaintext = yield* input.credentialCipher.decrypt(account.encryptedPayload);
    const stored = yield* Effect.try(() =>
      parseAgentAuthJson(provider, parseAgentAuthPayload(JSON.parse(plaintext)).authJson),
    );
    if (!stored.valid || stored.entry.accountId !== parsed.entry.accountId)
      return "skipped-invalid-file" as const;
    if (stored.entry.expires >= parsed.entry.expires) return "skipped-not-newer" as const;

    const payload = JSON.stringify(parsed.payload);
    const sealed = yield* input.credentialCipher.encrypt(payload);
    const syncs = yield* ConnectedAccountSyncRepo;
    const replaced = yield* syncs.replacePayload({
      id: account.id,
      expectedRevision: input.sourceRevision,
      keepStatus: true,
      kind: account.kind,
      encryptedPayload: sealed.sealed,
      encryptionKeyId: sealed.keyId,
      payloadSha256: sha256Hex(payload),
      metadata: { ...account.metadata, ...parsed.metadata },
    });
    if (replaced === undefined) return "skipped-superseded" as const;
    yield* syncs
      .updateSyncState({ id: account.id, lastSyncedAt: new Date(now) })
      .pipe(Effect.ignore({ log: "Warn", message: "Could not timestamp the refreshed login" }));
    return "synced" as const;
  });
