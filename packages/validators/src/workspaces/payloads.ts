import { Schema } from "effect";

import { StrictStruct, TrimmedNonEmpty } from "../schema.js";
import { osBuilderCompileResultSchema, type OsBuilderCompileResult } from "./builder.js";
import { runtimeAdapterIdSchema } from "./runtime-adapter-ids.js";
import {
  brokeredSecretsNotInEnv,
  workspaceBlueprintFields,
  workspaceBlueprintSchema,
  type WorkspaceBlueprint,
} from "./workspace-blueprint.js";

const runtimeAdapterLaunchResultSchema = StrictStruct({
  adapter: runtimeAdapterIdSchema,
  resourceId: TrimmedNonEmpty,
  reference: TrimmedNonEmpty,
  status: Schema.Literals(["pending", "running"]),
  endpoint: Schema.optional(TrimmedNonEmpty),
});

export const workspaceBuildSpecSchema = workspaceBlueprintSchema;

export type WorkspaceBuildSpec = WorkspaceBlueprint;

// Connected-account selection for workspace creation: account ids (or per-provider account names).
// Resolved by the workspaces module into blueprint runtime `credentialRefs`; never carries secret
// material. Explicit per-provider entries win over the profile's bindings.
export const newWorkspaceCredentialsSchema = Schema.Struct({
  profileId: Schema.optional(TrimmedNonEmpty),
  claude: Schema.optional(TrimmedNonEmpty),
  codex: Schema.optional(TrimmedNonEmpty),
  github: Schema.optional(TrimmedNonEmpty),
  antigravity: Schema.optional(TrimmedNonEmpty),
  pi: Schema.optional(TrimmedNonEmpty),
  opencode: Schema.optional(TrimmedNonEmpty),
});

// A blueprint, still strict and still checked, with the caller's credential selection beside it.
export const newWorkspaceSchema = StrictStruct({
  ...workspaceBlueprintFields,
  credentials: Schema.optional(newWorkspaceCredentialsSchema),
}).check(brokeredSecretsNotInEnv);

export const workspaceLaunchSchema = StrictStruct({
  compile: osBuilderCompileResultSchema,
  runtime: runtimeAdapterLaunchResultSchema,
});

export const workspaceBuildSchema = osBuilderCompileResultSchema;

export type NewWorkspaceCredentials = typeof newWorkspaceCredentialsSchema.Type;

export type NewWorkspace = typeof newWorkspaceSchema.Type;

export type WorkspaceLaunch = {
  compile: OsBuilderCompileResult;
  runtime: typeof runtimeAdapterLaunchResultSchema.Type;
};

export type WorkspaceBuild = OsBuilderCompileResult;
