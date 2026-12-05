import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { SqlError } from "effect/sql/SqlError";

import { SealantDB } from "../../../client/service.js";
import {
  connectedAccountDefaults,
  workspaceCredentialPlacements,
  connectedAccounts,
  type NewConnectedAccount,
} from "../../../schema.js";
import {
  ConnectedAccountRepoInvariantError,
  mapConnectedAccountRepoError,
  withDefaultFlag,
  API_KEY_KIND,
  withConnectedAccountRepoError,
} from "../shared.js";
import { ConnectedAccountRepo } from "./service.js";

export const make: Effect.Effect<ConnectedAccountRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    const accountsWithDefault = () =>
      db
        .select({
          account: connectedAccounts,
          defaultAccountId: connectedAccountDefaults.connectedAccountId,
        })
        .from(connectedAccounts)
        .leftJoin(
          connectedAccountDefaults,
          eq(connectedAccountDefaults.connectedAccountId, connectedAccounts.id),
        );
    return ConnectedAccountRepo.of({
      createConnectedAccount: (input) =>
        withConnectedAccountRepoError(
          "createConnectedAccount",
          Effect.gen(function* () {
            const [connectedAccount] = yield* db
              .insert(connectedAccounts)
              .values({
                id: input.id,
                ownerUserId: input.ownerUserId,
                provider: input.provider,
                name: input.name,
                kind: input.kind,
                encryptedPayload: input.encryptedPayload,
                encryptionKeyId: input.encryptionKeyId,
                payloadSha256: input.payloadSha256,
                metadata: input.metadata,
                ...(input.kind === API_KEY_KIND ? { apiKeyConnectedAt: new Date() } : {}),
              } satisfies NewConnectedAccount)
              .returning();

            if (connectedAccount === undefined) {
              return yield* new ConnectedAccountRepoInvariantError({
                operation: "createConnectedAccount",
                message: `Failed to create connected account for owner ${input.ownerUserId}.`,
              });
            }

            return connectedAccount;
          }),
        ),

      getById: (id) =>
        withConnectedAccountRepoError(
          "getById",
          Effect.gen(function* () {
            const [row] = yield* accountsWithDefault().where(eq(connectedAccounts.id, id)).limit(1);

            return row === undefined ? undefined : withDefaultFlag(row);
          }),
        ),

      getByOwnerProviderName: (input) =>
        withConnectedAccountRepoError(
          "getByOwnerProviderName",
          Effect.gen(function* () {
            const [connectedAccount] = yield* db
              .select()
              .from(connectedAccounts)
              .where(
                and(
                  eq(connectedAccounts.ownerUserId, input.ownerUserId),
                  eq(connectedAccounts.provider, input.provider),
                  eq(connectedAccounts.name, input.name),
                  isNull(connectedAccounts.archivedAt),
                ),
              )
              .limit(1);

            return connectedAccount;
          }),
        ),

      listByOwner: (ownerUserId) =>
        withConnectedAccountRepoError(
          "listByOwner",
          accountsWithDefault()
            .where(
              and(
                eq(connectedAccounts.ownerUserId, ownerUserId),
                isNull(connectedAccounts.archivedAt),
              ),
            )
            .orderBy(desc(connectedAccounts.createdAt))
            .pipe(Effect.map((rows) => rows.map(withDefaultFlag))),
        ),

      listByOwnerProvider: (input) =>
        withConnectedAccountRepoError(
          "listByOwnerProvider",
          accountsWithDefault()
            .where(
              and(
                eq(connectedAccounts.ownerUserId, input.ownerUserId),
                eq(connectedAccounts.provider, input.provider),
                isNull(connectedAccounts.archivedAt),
              ),
            )
            .orderBy(desc(connectedAccounts.createdAt))
            .pipe(Effect.map((rows) => rows.map(withDefaultFlag))),
        ),

      hasApiKeyHistory: (ownerUserId) =>
        withConnectedAccountRepoError(
          "hasApiKeyHistory",
          db
            .select({ id: connectedAccounts.id })
            .from(connectedAccounts)
            .where(
              and(
                eq(connectedAccounts.ownerUserId, ownerUserId),
                isNotNull(connectedAccounts.apiKeyConnectedAt),
              ),
            )
            .limit(1)
            .pipe(Effect.map((rows) => rows.length > 0)),
        ),

      withOwnerLock: (ownerUserId, use) =>
        db
          .transaction(() =>
            Effect.gen(function* () {
              yield* withConnectedAccountRepoError(
                "withOwnerLock",
                db.execute(
                  sql`select pg_advisory_xact_lock(hashtextextended(${`connected-accounts ${ownerUserId}`}, 0))`,
                ),
              );
              return yield* use;
            }),
          )
          .pipe(
            Effect.mapError((error) =>
              error instanceof SqlError
                ? mapConnectedAccountRepoError("withOwnerLock", error)
                : error,
            ),
          ),

      getDefault: (input) =>
        withConnectedAccountRepoError(
          "getDefault",
          Effect.gen(function* () {
            const [row] = yield* db
              .select({ account: connectedAccounts })
              .from(connectedAccountDefaults)
              .innerJoin(
                connectedAccounts,
                eq(connectedAccountDefaults.connectedAccountId, connectedAccounts.id),
              )
              .where(
                and(
                  eq(connectedAccountDefaults.ownerUserId, input.ownerUserId),
                  eq(connectedAccountDefaults.provider, input.provider),
                ),
              )
              .limit(1);

            return row?.account;
          }),
        ),

      setDefault: (input) =>
        withConnectedAccountRepoError(
          "setDefault",
          db
            .insert(connectedAccountDefaults)
            .values({
              ownerUserId: input.ownerUserId,
              provider: input.provider,
              connectedAccountId: input.connectedAccountId,
            })
            .onConflictDoUpdate({
              target: [connectedAccountDefaults.ownerUserId, connectedAccountDefaults.provider],
              set: {
                connectedAccountId: input.connectedAccountId,
                updatedAt: new Date(),
              },
              setWhere: sql`${connectedAccountDefaults.connectedAccountId} is distinct from ${input.connectedAccountId}`,
            })
            .pipe(Effect.asVoid),
        ),

      backfillDefaults: withConnectedAccountRepoError(
        "backfillDefaults",
        db
          .execute<{ readonly owner_user_id: string }>(
            sql`insert into ${connectedAccountDefaults} (owner_user_id, provider, connected_account_id, updated_at)
              select owner_user_id, provider, id, now() from ${connectedAccounts}
              where name = 'default' and archived_at is null
              on conflict (owner_user_id, provider) do update
                set connected_account_id = excluded.connected_account_id, updated_at = now()
                where ${connectedAccountDefaults}.connected_account_id in (
                  select id from ${connectedAccounts} where archived_at is not null
                )
              returning owner_user_id`,
            "objects",
          )
          .pipe(Effect.map((rows) => rows.length)),
      ),

      listActiveByProviderKind: (input) =>
        withConnectedAccountRepoError(
          "listActiveByProviderKind",
          db
            .select()
            .from(connectedAccounts)
            .where(
              and(
                eq(connectedAccounts.provider, input.provider),
                eq(connectedAccounts.kind, input.kind),
                eq(connectedAccounts.status, "active"),
                isNull(connectedAccounts.archivedAt),
              ),
            )
            .orderBy(desc(connectedAccounts.createdAt)),
        ),

      listKindUnchecked: (provider) =>
        withConnectedAccountRepoError(
          "listKindUnchecked",
          db
            .select()
            .from(connectedAccounts)
            .where(
              and(
                eq(connectedAccounts.provider, provider),
                eq(connectedAccounts.kindUnchecked, true),
              ),
            )
            .orderBy(desc(connectedAccounts.createdAt)),
        ),

      archiveAndClearDefault: (input) =>
        withConnectedAccountRepoError(
          "archiveAndClearDefault",
          db.transaction(() =>
            Effect.gen(function* () {
              const [connectedAccount] = yield* db
                .update(connectedAccounts)
                .set({ status: "archived", archivedAt: new Date() })
                .where(
                  and(
                    eq(connectedAccounts.id, input.id),
                    eq(connectedAccounts.ownerUserId, input.ownerUserId),
                    isNull(connectedAccounts.archivedAt),
                  ),
                )
                .returning();

              if (connectedAccount !== undefined) {
                yield* db
                  .update(workspaceCredentialPlacements)
                  .set({ state: "removing" })
                  .where(eq(workspaceCredentialPlacements.accountId, connectedAccount.id));
                yield* db
                  .update(connectedAccountDefaults)
                  .set({ connectedAccountId: null, updatedAt: new Date() })
                  .where(
                    and(
                      eq(connectedAccountDefaults.ownerUserId, connectedAccount.ownerUserId),
                      eq(connectedAccountDefaults.provider, connectedAccount.provider),
                      eq(connectedAccountDefaults.connectedAccountId, connectedAccount.id),
                    ),
                  );
              }

              return connectedAccount;
            }),
          ),
        ),

      restore: (input) =>
        withConnectedAccountRepoError(
          "restore",
          Effect.gen(function* () {
            const [connectedAccount] = yield* db
              .update(connectedAccounts)
              .set({
                status: "active",
                archivedAt: null,
                invalidAt: null,
                ...(input.name === undefined ? {} : { name: input.name }),
              })
              .where(
                and(
                  eq(connectedAccounts.id, input.id),
                  eq(connectedAccounts.ownerUserId, input.ownerUserId),
                ),
              )
              .returning();

            return connectedAccount;
          }),
        ),
    });
  },
);

export const layer: Layer.Layer<ConnectedAccountRepo, never, SealantDB> = Layer.effect(
  ConnectedAccountRepo,
  make,
);
