import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { connectedAccounts } from "../../../schema.js";
import { API_KEY_KIND, revisionAfterStoring, withConnectedAccountRepoError } from "../shared.js";
import { ConnectedAccountSyncRepo } from "./service.js";

export const make: Effect.Effect<ConnectedAccountSyncRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    return ConnectedAccountSyncRepo.of({
      replacePayload: (input) =>
        withConnectedAccountRepoError(
          "replacePayload",
          Effect.gen(function* () {
            const [connectedAccount] = yield* db
              .update(connectedAccounts)
              .set({
                ...(input.kind === undefined ? {} : { kind: input.kind, kindUnchecked: false }),
                ...(input.kind === API_KEY_KIND
                  ? {
                      apiKeyConnectedAt: sql`coalesce(${connectedAccounts.apiKeyConnectedAt}, now())`,
                    }
                  : {}),
                encryptedPayload: input.encryptedPayload,
                encryptionKeyId: input.encryptionKeyId,
                payloadSha256: input.payloadSha256,
                credentialRevision: revisionAfterStoring(input.payloadSha256),
                metadata: input.metadata,
                ...(input.keepStatus === true ? {} : { status: "active", invalidAt: null }),
              })
              .where(
                and(
                  eq(connectedAccounts.id, input.id),
                  input.expectedRevision === undefined
                    ? undefined
                    : eq(connectedAccounts.credentialRevision, input.expectedRevision),
                ),
              )
              .returning();

            return connectedAccount;
          }),
        ),

      updateSyncState: (input) =>
        withConnectedAccountRepoError(
          "updateSyncState",
          Effect.gen(function* () {
            const set = {
              ...(input.metadataPatch === undefined
                ? {}
                : {
                    metadata: sql`coalesce(${connectedAccounts.metadata}, '{}'::jsonb) || ${JSON.stringify(input.metadataPatch)}::jsonb`,
                  }),
              ...(input.lastSyncedAt === undefined ? {} : { lastSyncedAt: input.lastSyncedAt }),
              ...(input.lastUsedAt === undefined ? {} : { lastUsedAt: input.lastUsedAt }),
            };

            if (Object.keys(set).length === 0) {
              const [connectedAccount] = yield* db
                .select()
                .from(connectedAccounts)
                .where(eq(connectedAccounts.id, input.id))
                .limit(1);

              return connectedAccount;
            }

            const [connectedAccount] = yield* db
              .update(connectedAccounts)
              .set(set)
              .where(eq(connectedAccounts.id, input.id))
              .returning();

            return connectedAccount;
          }),
        ),

      markInvalid: (input) =>
        withConnectedAccountRepoError(
          "markInvalid",
          Effect.gen(function* () {
            const [connectedAccount] = yield* db
              .update(connectedAccounts)
              .set({ status: "invalid", invalidAt: new Date() })
              .where(
                and(
                  eq(connectedAccounts.id, input.id),
                  isNull(connectedAccounts.archivedAt),
                  input.revision === undefined
                    ? undefined
                    : eq(connectedAccounts.credentialRevision, input.revision),
                ),
              )
              .returning();

            return connectedAccount;
          }),
        ),

      claimRefresh: (input) =>
        withConnectedAccountRepoError(
          "claimRefresh",
          Effect.gen(function* () {
            const [claimed] = yield* db
              .update(connectedAccounts)
              .set({ refreshClaimedUntil: input.until })
              .where(
                and(
                  eq(connectedAccounts.id, input.id),
                  isNull(connectedAccounts.archivedAt),
                  or(
                    isNull(connectedAccounts.refreshClaimedUntil),
                    lt(connectedAccounts.refreshClaimedUntil, input.now),
                  ),
                ),
              )
              .returning();

            return claimed;
          }),
        ),

      releaseRefresh: (input) =>
        withConnectedAccountRepoError(
          "releaseRefresh",
          db
            .update(connectedAccounts)
            .set({ refreshClaimedUntil: null })
            .where(
              and(
                eq(connectedAccounts.id, input.id),
                eq(connectedAccounts.refreshClaimedUntil, input.claimedUntil),
              ),
            )
            .pipe(Effect.asVoid),
        ),
    });
  });

export const layer: Layer.Layer<ConnectedAccountSyncRepo, never, SealantDB> = Layer.effect(
  ConnectedAccountSyncRepo,
  make,
);
