import { and, eq } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import {
  connectedAccountDefaults,
  connectedAccounts,
  profileConnectedAccounts,
  type NewProfileConnectedAccount,
} from "../../../schema.js";
import {
  ConnectedAccountRepoInvariantError,
  withDefaultFlag,
  withConnectedAccountRepoError,
} from "../shared.js";
import { ConnectedAccountBindingRepo } from "./service.js";

export const make: Effect.Effect<ConnectedAccountBindingRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    return ConnectedAccountBindingRepo.of({
      setProfileBinding: (input) =>
        withConnectedAccountRepoError(
          "setProfileBinding",
          Effect.gen(function* () {
            const [binding] = yield* db
              .insert(profileConnectedAccounts)
              .values({
                profileId: input.profileId,
                provider: input.provider,
                connectedAccountId: input.connectedAccountId,
              } satisfies NewProfileConnectedAccount)
              .onConflictDoUpdate({
                target: [profileConnectedAccounts.profileId, profileConnectedAccounts.provider],
                set: {
                  connectedAccountId: input.connectedAccountId,
                  updatedAt: new Date(),
                },
              })
              .returning();

            if (binding === undefined) {
              return yield* new ConnectedAccountRepoInvariantError({
                operation: "setProfileBinding",
                message: `Failed to bind connected account ${input.connectedAccountId} to profile ${input.profileId}.`,
              });
            }

            return binding;
          }),
        ),

      clearProfileBinding: (input) =>
        withConnectedAccountRepoError(
          "clearProfileBinding",
          Effect.gen(function* () {
            const [binding] = yield* db
              .delete(profileConnectedAccounts)
              .where(
                and(
                  eq(profileConnectedAccounts.profileId, input.profileId),
                  eq(profileConnectedAccounts.provider, input.provider),
                ),
              )
              .returning();

            return binding;
          }),
        ),

      listProfileBindings: (profileId) =>
        withConnectedAccountRepoError(
          "listProfileBindings",
          db
            .select()
            .from(profileConnectedAccounts)
            .where(eq(profileConnectedAccounts.profileId, profileId)),
        ),

      listBindingsForAccount: (connectedAccountId) =>
        withConnectedAccountRepoError(
          "listBindingsForAccount",
          db
            .select()
            .from(profileConnectedAccounts)
            .where(eq(profileConnectedAccounts.connectedAccountId, connectedAccountId)),
        ),

      getBindingsForProfileWithAccounts: (profileId) =>
        withConnectedAccountRepoError(
          "getBindingsForProfileWithAccounts",
          db
            .select({
              binding: profileConnectedAccounts,
              account: connectedAccounts,
              defaultAccountId: connectedAccountDefaults.connectedAccountId,
            })
            .from(profileConnectedAccounts)
            .innerJoin(
              connectedAccounts,
              eq(profileConnectedAccounts.connectedAccountId, connectedAccounts.id),
            )
            .leftJoin(
              connectedAccountDefaults,
              eq(connectedAccountDefaults.connectedAccountId, connectedAccounts.id),
            )
            .where(eq(profileConnectedAccounts.profileId, profileId))
            .pipe(
              Effect.map((rows) =>
                rows.map((row) => ({
                  binding: row.binding,
                  account: withDefaultFlag(row),
                })),
              ),
            ),
        ),
    });
  });

export const layer: Layer.Layer<ConnectedAccountBindingRepo, never, SealantDB> = Layer.effect(
  ConnectedAccountBindingRepo,
  make,
);
