/**
 * A connected account's bookkeeping write against a real, migrated Postgres. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable database; rows go under a fresh owner, removed at the
 * end).
 */
import { randomUUID } from "node:crypto";

import * as PgClient from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect, Layer, Redacted } from "effect";

import * as SealantDBLayer from "../../client/layer.js";
import { SealantDB } from "../../client/service.js";
import { user } from "../../schema/auth.js";
import * as ConnectedAccountRepoLayer from "./account/layer.js";
import { ConnectedAccountRepo } from "./account/service.js";
import * as ConnectedAccountSyncRepoLayer from "./sync/layer.js";
import { ConnectedAccountSyncRepo } from "./sync/service.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const TestLayer = Layer.mergeAll(
  ConnectedAccountRepoLayer.layer,
  ConnectedAccountSyncRepoLayer.layer,
).pipe(
  Layer.provideMerge(SealantDBLayer.layer),
  Layer.provideMerge(PgClient.layer({ url: Redacted.make(DATABASE_URL ?? "") })),
);

describe.skipIf(DATABASE_URL === undefined)("a connected account's sync state (Postgres)", () => {
  it.live(
    "keeps the expiry a refresh stored when a sweep that read the row before records its outcome",
    () =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const accounts = yield* ConnectedAccountRepo;
        const syncs = yield* ConnectedAccountSyncRepo;
        const id = randomUUID();
        const owner = `user_${id}`;
        yield* Effect.addFinalizer(() =>
          Effect.orDie(db.delete(user).where(eq(user.id, owner))).pipe(Effect.ignore),
        );
        yield* db.insert(user).values({ id: owner, name: "sync", email: `${owner}@example.test` });
        const oldExpiry = Date.parse("2026-12-03T08:00:00.000Z");
        const newExpiry = Date.parse("2026-12-03T16:00:00.000Z");

        // The sweep lists the account: this is the row it holds for the rest of its pass.
        const listed = yield* accounts.createConnectedAccount({
          id: `cacc_${id}`,
          ownerUserId: owner,
          provider: "claude",
          name: "default",
          kind: "credentials-json",
          encryptedPayload: "sealed:old",
          encryptionKeyId: "k-test",
          payloadSha256: "sha-old",
          metadata: { expiresAt: oldExpiry, subscriptionType: "max" },
        });

        // The refresh persists the rotated login, with its new expiry, as the sync-back does.
        yield* syncs.replacePayload({
          id: listed.id,
          expectedRevision: listed.credentialRevision,
          kind: "credentials-json",
          encryptedPayload: "sealed:new",
          encryptionKeyId: "k-test",
          payloadSha256: "sha-new",
          metadata: { ...listed.metadata, expiresAt: newExpiry },
        });

        // The sweep records what it did, from the row it listed before the refresh.
        const recorded = yield* syncs.updateSyncState({
          id: listed.id,
          metadataPatch: { lastRefreshOutcome: "refreshed" },
        });

        const expected = {
          expiresAt: newExpiry,
          subscriptionType: "max",
          lastRefreshOutcome: "refreshed",
        };
        expect(recorded?.metadata).toEqual(expected);
        expect((yield* accounts.getById(listed.id))?.metadata).toEqual(expected);
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
