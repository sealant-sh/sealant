/**
 * Users wire contracts — identity rows for products that own their own login.
 *
 * A SERVICE PRINCIPAL (Mend) provisions one Sealant user per person and then acts on their behalf
 * through the `ownerUserId` every owned endpoint carries. `ensureUser` is idempotent on email so
 * the caller can run it on every sign-in without bookkeeping; the id is the owner id to use from
 * then on. Sign-in credentials are never part of this surface — better-auth (web) owns those.
 */
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";

import { PersonId } from "./person-id.js";

const NonEmptyString = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed());

export const userSchema = Schema.Struct({
  userId: PersonId,
  email: NonEmptyString,
  name: NonEmptyString,
  createdAt: Schema.String,
});
export type UserWire = typeof userSchema.Type;

export const ensureUserRequestSchema = Schema.Struct({
  /** Matched case-insensitively; the stored form is lower-cased. */
  email: NonEmptyString,
  name: NonEmptyString,
  /** Caller-chosen id for a NEW user (`usr_…`); ignored when the email already exists. */
  userId: Schema.optional(PersonId),
});
export type EnsureUserRequest = typeof ensureUserRequestSchema.Type;

export const ensureUserResponseSchema = Schema.Struct({
  ...userSchema.fields,
  /** True when this call created the user. */
  created: Schema.Boolean,
});
export type EnsureUserResponse = typeof ensureUserResponseSchema.Type;

/**
 * The person a user is (Mend ADR 0016: a person's Linux identity, the same in every workspace):
 * their id in a capture owner map, their uid (40001–49999) and their home, an absolute normalised
 * path under the deployment's homes root (`SEALANT_PERSON_HOMES_ROOT`, default `/home`).
 */
export const personBindingSchema = Schema.Struct({
  id: NonEmptyString,
  uid: Schema.Int,
  home: NonEmptyString,
});
export type PersonBindingWire = typeof personBindingSchema.Type;

export const bindUserPersonResponseSchema = Schema.Struct({
  userId: PersonId,
  person: personBindingSchema,
  /** True when this call made the binding; false when it was already exactly this. */
  created: Schema.Boolean,
});
export type BindUserPersonResponse = typeof bindUserPersonResponseSchema.Type;

/**
 * A binding that would change one already made: the user is bound to another person
 * (`person-binding-differs`), or the person id or uid is another user's (`person-taken`). A
 * binding is never changed through the API; the answer names no other user's values.
 */
export class UserPersonConflictError extends Schema.TaggedError<UserPersonConflictError>()(
  "UserPersonConflictError",
  {
    message: Schema.String,
    code: Schema.Literals(["person-binding-differs", "person-taken"]),
  },
  { httpApiStatus: 409 },
) {}

export class UserBadRequestError extends Schema.TaggedError<UserBadRequestError>()(
  "UserBadRequestError",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class UserNotFoundError extends Schema.TaggedError<UserNotFoundError>()(
  "UserNotFoundError",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

export class UserInternalServerError extends Schema.TaggedError<UserInternalServerError>()(
  "UserInternalServerError",
  { message: Schema.String },
  { httpApiStatus: 500 },
) {
  get isRetryable(): true {
    return true;
  }
}

const userIdParams = Schema.Struct({ userId: PersonId });

export const UsersGroup = HttpApiGroup.make("users")
  .add(
    HttpApiEndpoint.post("ensureUser", "/", {
      payload: ensureUserRequestSchema,
      success: ensureUserResponseSchema,
      error: [UserBadRequestError, UserInternalServerError],
    }),
  )
  .add(
    HttpApiEndpoint.post("bindUserPerson", "/:userId/person", {
      params: userIdParams,
      payload: personBindingSchema,
      success: bindUserPersonResponseSchema,
      error: [
        UserBadRequestError,
        UserNotFoundError,
        UserPersonConflictError,
        UserInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.get("getUser", "/:userId", {
      params: userIdParams,
      success: userSchema,
      error: [UserNotFoundError, UserInternalServerError],
    }),
  )
  .annotate(
    OpenApi.Description,
    "Identity rows for products that own their own login and act on behalf of their users.",
  );
