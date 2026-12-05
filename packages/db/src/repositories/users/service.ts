import { Context, Effect, Schema } from "effect";

/*
Identity rows (the better-auth `user` table). Two writers exist: better-auth on the web side, and
SERVICE PRINCIPALS through `POST /v1/users` — a product that owns its own login (Mend) provisions
one Sealant user per person and acts on their behalf. `ensureUser` is the idempotent upsert that
path rides on; it never touches sign-in rows. `hasAnySignInAccounts` checks `account` (credential
rows), not `user`: the seeded SDK owner (usr_local) and service-provisioned users have no
credentials and must not count as "this deployment is set up".
*/

export const userRepoOperationSchema = Schema.Literals([
  "hasAnySignInAccounts",
  "ensureUser",
  "getUserById",
  "bindPerson",
  "getPersonBinding",
]);

export class UserRepoUnexpectedError extends Schema.TaggedError<UserRepoUnexpectedError>()(
  "UserRepoUnexpectedError",
  {
    operation: userRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type UserRepoError = UserRepoUnexpectedError;

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly createdAt: Date;
}

export interface EnsureUserInput {
  /** Caller-chosen id for a NEW row; ignored when the email already exists. */
  readonly id?: string;
  readonly email: string;
  readonly name: string;
}

export interface EnsureUserResult {
  readonly user: UserRecord;
  /** True when this call inserted the row. */
  readonly created: boolean;
}

/** The person a user is: their owner-map id, uid and home (Mend ADR 0016). */
export interface PersonBinding {
  readonly personId: string;
  readonly uid: number;
  readonly home: string;
}

/**
 * What a bind did: bound (now, or already with exactly these values), refused because the user
 * is already bound to another person (never overwritten), or refused because another user holds
 * this person id or uid.
 */
export type BindPersonResult =
  | { readonly kind: "bound"; readonly created: boolean }
  | { readonly kind: "differs" }
  | { readonly kind: "taken"; readonly by: "person-id" | "uid" };

export interface UserRepoService {
  /**
   * True once any sign-in capable account exists (better-auth `account` row). Existence check
   * (LIMIT 1), not a count — this gates anonymous navigations.
   */
  readonly hasAnySignInAccounts: () => Effect.Effect<boolean, UserRepoError>;
  /** Idempotent on email: returns the existing row (name refreshed) or inserts one. */
  readonly ensureUser: (input: EnsureUserInput) => Effect.Effect<EnsureUserResult, UserRepoError>;
  readonly getUserById: (id: string) => Effect.Effect<UserRecord | undefined, UserRepoError>;
  /** Binds `userId` to a person once; the same values again are a no-op, others are refused. */
  readonly bindPerson: (
    userId: string,
    person: PersonBinding,
  ) => Effect.Effect<BindPersonResult, UserRepoError>;
  readonly getPersonBinding: (
    userId: string,
  ) => Effect.Effect<PersonBinding | undefined, UserRepoError>;
}

export class UserRepo extends Context.Service<UserRepo, UserRepoService>()(
  "@sealant/db/repositories/users/UserRepo",
) {}
