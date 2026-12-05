import { eq, or } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { SealantDB } from "../../client/service.js";
import { account, user, userPersonBinding } from "../../schema.js";
import { type UserRecord, UserRepo, type UserRepoError, userRepoOperationSchema, type UserRepoService, UserRepoUnexpectedError } from "./service.js";

type UserRepoOperation = typeof userRepoOperationSchema.Type;

const withUserRepoError = <A, E>(
  operation: UserRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, UserRepoError> => {
  return effect.pipe(
    Effect.mapError((cause) => {
      if (cause instanceof UserRepoUnexpectedError) {
        return cause;
      }

      return new UserRepoUnexpectedError({
        operation,
        message: cause instanceof Error ? cause.message : `${operation} failed.`,
        cause,
      });
    }),
  );
};

const toRecord = (row: {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly createdAt: Date;
}): UserRecord => ({ id: row.id, email: row.email, name: row.name, createdAt: row.createdAt });

export const make: Effect.Effect<UserRepo["Service"], never, SealantDB> = Effect.gen(function* () {
    const db = yield* SealantDB;

    return {
      ensureUser: (input) =>
        withUserRepoError(
          "ensureUser",
          Effect.gen(function* () {
            const email = input.email.trim().toLowerCase();
            const [existing] = yield* db
              .select({
                id: user.id,
                email: user.email,
                name: user.name,
                createdAt: user.createdAt,
              })
              .from(user)
              .where(eq(user.email, email))
              .limit(1);
            if (existing !== undefined) {
              if (existing.name !== input.name) {
                yield* db.update(user).set({ name: input.name }).where(eq(user.id, existing.id));
              }
              return { user: toRecord({ ...existing, name: input.name }), created: false };
            }
            const id = input.id ?? `usr_${crypto.randomUUID()}`;
            const [inserted] = yield* db
              .insert(user)
              .values({ id, email, name: input.name, emailVerified: true })
              .onConflictDoNothing({ target: user.email })
              .returning({
                id: user.id,
                email: user.email,
                name: user.name,
                createdAt: user.createdAt,
              });
            if (inserted !== undefined) {
              return { user: toRecord(inserted), created: true };
            }
            // Lost a race with a concurrent insert of the same email: read the winner.
            const [winner] = yield* db
              .select({
                id: user.id,
                email: user.email,
                name: user.name,
                createdAt: user.createdAt,
              })
              .from(user)
              .where(eq(user.email, email))
              .limit(1);
            if (winner === undefined) {
              return yield* Effect.fail(new Error(`User vanished after insert race: ${email}`));
            }
            return { user: toRecord(winner), created: false };
          }),
        ),
      getUserById: (id) =>
        withUserRepoError(
          "getUserById",
          Effect.gen(function* () {
            const [row] = yield* db
              .select({
                id: user.id,
                email: user.email,
                name: user.name,
                createdAt: user.createdAt,
              })
              .from(user)
              .where(eq(user.id, id))
              .limit(1);
            return row === undefined ? undefined : toRecord(row);
          }),
        ),
      getPersonBinding: (userId) =>
        withUserRepoError(
          "getPersonBinding",
          Effect.gen(function* () {
            const [row] = yield* db
              .select()
              .from(userPersonBinding)
              .where(eq(userPersonBinding.userId, userId))
              .limit(1);
            return row === undefined
              ? undefined
              : { personId: row.personId, uid: row.personUid, home: row.personHome };
          }),
        ),
      bindPerson: (userId, person) =>
        withUserRepoError(
          "bindPerson",
          Effect.gen(function* () {
            const same = (row: { personId: string; personUid: number; personHome: string }) =>
              row.personId === person.personId &&
              row.personUid === person.uid &&
              row.personHome === person.home;
            const inserted = yield* db
              .insert(userPersonBinding)
              .values({
                userId,
                personId: person.personId,
                personUid: person.uid,
                personHome: person.home,
              })
              .onConflictDoNothing()
              .returning({ userId: userPersonBinding.userId });
            if (inserted.length > 0) return { kind: "bound", created: true } as const;
            // Nothing written: this user is bound already, or the person id or uid is another's.
            const rows = yield* db
              .select()
              .from(userPersonBinding)
              .where(
                or(
                  eq(userPersonBinding.userId, userId),
                  eq(userPersonBinding.personId, person.personId),
                  eq(userPersonBinding.personUid, person.uid),
                ),
              );
            const own = rows.find((row) => row.userId === userId);
            if (own !== undefined) {
              return same(own)
                ? ({ kind: "bound", created: false } as const)
                : ({ kind: "differs" } as const);
            }
            const holder = rows.find((row) => row.userId !== userId);
            return {
              kind: "taken",
              by: holder !== undefined && holder.personId === person.personId ? "person-id" : "uid",
            } as const;
          }),
        ),
      hasAnySignInAccounts: () =>
        withUserRepoError(
          "hasAnySignInAccounts",
          Effect.gen(function* () {
            const [row] = yield* db.select({ id: account.id }).from(account).limit(1);

            return row !== undefined;
          }),
        ),
    } satisfies UserRepoService;
  });

export const layer: Layer.Layer<UserRepo, never, SealantDB> = Layer.effect(UserRepo, make);
