import { Context, Effect, Schema } from "effect";

import {
  type Profile,
  type ProfileEnvVar,
  type ProfileRevision,
  type ProfileSecretBinding,
  type ProfileSshKeyBinding,
  type ProfileSshSetting,
  type ProfileStatus,
} from "../../schema.js";

export interface CreateProfileInput {
  readonly id: string;
  readonly ownerUserId: string;
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly status?: ProfileStatus;
}

export interface ProfileRevisionEnvVarInput {
  readonly id: string;
  readonly key: string;
  readonly value: string;
}

export interface ProfileRevisionSecretBindingInput {
  readonly id: string;
  readonly targetKey: string;
  readonly secretId: string;
  readonly secretVersionId?: string;
  readonly isRequired?: boolean;
}

export interface ProfileRevisionSshSettingsInput {
  readonly enabled?: boolean;
  readonly listenPort?: number;
  readonly hostAllowlist?: string[];
  readonly sessionTimeoutMinutes?: number;
  readonly authorizedKeysRef?: string;
}

export interface ProfileRevisionSshKeyBindingInput {
  readonly sshKeyId: string;
  readonly purpose?: ProfileSshKeyBinding["purpose"];
}

export interface CreateProfileRevisionGraphInput {
  readonly id: string;
  readonly profileId: string;
  readonly version?: number;
  readonly createdByUserId?: string;
  readonly changeSummary?: string;
  readonly fingerprint: string;
  readonly configPatch: ProfileRevision["configPatch"];
  readonly envVars?: readonly ProfileRevisionEnvVarInput[];
  readonly secretBindings?: readonly ProfileRevisionSecretBindingInput[];
  readonly sshSettings?: ProfileRevisionSshSettingsInput;
  readonly sshKeyBindings?: readonly ProfileRevisionSshKeyBindingInput[];
  readonly setAsActive?: boolean;
}

export interface SetActiveProfileRevisionInput {
  readonly profileId: string;
  readonly revisionId: string;
}

export interface ListProfilesByOwnerInput {
  readonly ownerUserId: string;
  readonly status?: ProfileStatus;
  readonly limit?: number;
}

export interface ProfileRevisionGraph {
  readonly revision: ProfileRevision;
  readonly envVars: readonly ProfileEnvVar[];
  readonly secretBindings: readonly ProfileSecretBinding[];
  readonly sshSettings: ProfileSshSetting | null;
  readonly sshKeyBindings: readonly ProfileSshKeyBinding[];
}

/** @deprecated Use ProfileRepoService instead. */
export type ProfileRepository = ProfileRepoService;

export const profileRepoOperationSchema = Schema.Literals([
  "createProfile",
  "createProfileRevisionGraph",
  "getActiveProfileRevision",
  "getProfileById",
  "getProfileRevisionGraph",
  "listProfilesByOwner",
  "setActiveProfileRevision",
]);

export class ProfileRepoInvariantError extends Schema.TaggedError<ProfileRepoInvariantError>()(
  "ProfileRepoInvariantError",
  {
    operation: profileRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class ProfileRepoUnexpectedError extends Schema.TaggedError<ProfileRepoUnexpectedError>()(
  "ProfileRepoUnexpectedError",
  {
    operation: profileRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const profileRepoErrorSchema = Schema.Union([
  ProfileRepoInvariantError,
  ProfileRepoUnexpectedError,
]);

export type ProfileRepoError = typeof profileRepoErrorSchema.Type;

export interface ProfileRepoService {
  readonly createProfile: (input: CreateProfileInput) => Effect.Effect<Profile, ProfileRepoError>;
  readonly getProfileById: (id: string) => Effect.Effect<Profile | undefined, ProfileRepoError>;
  readonly listProfilesByOwner: (
    input: ListProfilesByOwnerInput,
  ) => Effect.Effect<readonly Profile[], ProfileRepoError>;
  readonly getProfileRevisionGraph: (
    revisionId: string,
  ) => Effect.Effect<ProfileRevisionGraph | null, ProfileRepoError>;
  readonly getActiveProfileRevision: (
    profileId: string,
  ) => Effect.Effect<ProfileRevisionGraph | null, ProfileRepoError>;
  readonly setActiveProfileRevision: (
    input: SetActiveProfileRevisionInput,
  ) => Effect.Effect<Profile | null, ProfileRepoError>;
  readonly createProfileRevisionGraph: (
    input: CreateProfileRevisionGraphInput,
  ) => Effect.Effect<ProfileRevisionGraph, ProfileRepoError>;
}

export class ProfileRepo extends Context.Service<ProfileRepo, ProfileRepoService>()(
  "@sealant/db/repositories/profiles/ProfileRepo",
) {}
