import { Effect, Schema } from "effect";

import { StrictStruct, TrimmedNonEmpty, Url } from "../schema.js";
import {
  concreteWorkspaceTargetOsFamilySchema,
  osBuilderCompileInputSchema,
  osBuilderCompileResultSchema,
  type OsBuilder,
  type OsBuilderCompileInput,
} from "./builder.js";
import { workspaceBlueprintSchema, workspaceCustomizationSchema } from "./workspace-blueprint.js";

const nonEmptyStringSchema = TrimmedNonEmpty;

export const buildkitTargetOsFamilySchema = concreteWorkspaceTargetOsFamilySchema;

/**
 * The managed distro families — the subset of target OS families with a distro definition
 * (base image + package manager + package map). "custom" is deliberately NOT here: a custom
 * base image skips distro package installs entirely.
 */
export const buildkitDistroOsFamilySchema = concreteWorkspaceTargetOsFamilySchema.pick([
  "nix",
  "fedora",
  "arch",
  "ubuntu",
]);

// "none" is the custom-base mode: no distro package manager — requested packages install through
// the base image's own detected package manager (apt/apk/dnf/pacman) or fail readable.
export const buildkitPackageManagerSchema = Schema.Literals([
  "dnf",
  "pacman",
  "nix",
  "apt",
  "none",
]);

export const buildkitSecretUsePhaseSchema = Schema.Literals(["build", "runtime"]);
export const buildkitSecretKindSchema = Schema.Literals(["secret", "ssh-key", "ssh-known-hosts"]);

export const buildkitSecretSchema = StrictStruct({
  id: nonEmptyStringSchema,
  kind: buildkitSecretKindSchema.pipe(Schema.withDecodingDefault(Effect.succeed("secret"))),
  phase: buildkitSecretUsePhaseSchema,
  sourceRef: nonEmptyStringSchema,
});

export const resolvedImagePackageSchema = StrictStruct({
  requestId: nonEmptyStringSchema,
  requestedVersion: Schema.optional(nonEmptyStringSchema),
  // Empty for a package the catalog installs from a pinned upstream release instead of the
  // family's repositories (mise on Fedora, for one).
  installPackages: Schema.Array(nonEmptyStringSchema),
});

export const resolvedDotfilesPlanSchema = StrictStruct({
  sourceId: nonEmptyStringSchema,
  manager: Schema.Literals(["auto", "chezmoi", "stow", "copy"]),
  url: Url,
  // Absent means the remote's default branch — the clone omits `--branch`.
  ref: Schema.optional(nonEmptyStringSchema),
  target: Schema.Literals(["home", "config"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("home")),
  ),
  bootstrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  bootstrapCommand: Schema.optional(nonEmptyStringSchema),
  applyAt: Schema.Literals(["build", "runtime"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("build")),
  ),
  authSecretId: Schema.optional(nonEmptyStringSchema),
  githubInstallationRepositoryId: Schema.optional(nonEmptyStringSchema),
});

export const resolvedImagePlanSchema = StrictStruct({
  blueprint: workspaceBlueprintSchema,
  osFamily: buildkitTargetOsFamilySchema,
  baseImage: nonEmptyStringSchema,
  packageManager: buildkitPackageManagerSchema,
  packages: Schema.Array(resolvedImagePackageSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  customization: workspaceCustomizationSchema,
  dotfiles: Schema.optional(resolvedDotfilesPlanSchema),
  buildSecrets: Schema.Array(buildkitSecretSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  runtimeSecrets: Schema.Array(buildkitSecretSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  imageEnv: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  runtimeEnv: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});

export const buildkitBuildSpecSchema = StrictStruct({
  contextDirectory: nonEmptyStringSchema,
  containerfilePath: nonEmptyStringSchema,
  imageReference: nonEmptyStringSchema,
  push: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  secrets: Schema.Array(
    StrictStruct({
      id: nonEmptyStringSchema,
      sourceRef: nonEmptyStringSchema,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  buildArgs: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});

export const buildkitOsBuilderCompileInputSchema = osBuilderCompileInputSchema;

export const buildkitOsBuilderCompileResultSchema = StrictStruct({
  ...osBuilderCompileResultSchema.fields,
  buildkit: StrictStruct({
    imagePlan: resolvedImagePlanSchema,
    spec: buildkitBuildSpecSchema,
  }),
});

export const parseBuildkitBuildSpec = (input: unknown): BuildkitBuildSpec => {
  return Schema.decodeUnknownSync(buildkitBuildSpecSchema)(input);
};

export const parseResolvedImagePlan = (input: unknown): ResolvedImagePlan => {
  return Schema.decodeUnknownSync(resolvedImagePlanSchema)(input);
};

export const parseBuildkitOsBuilderCompileInput = (
  input: unknown,
): BuildkitOsBuilderCompileInput => {
  return Schema.decodeUnknownSync(buildkitOsBuilderCompileInputSchema)(input);
};

export const parseBuildkitOsBuilderCompileResult = (
  input: unknown,
): BuildkitOsBuilderCompileResult => {
  return Schema.decodeUnknownSync(buildkitOsBuilderCompileResultSchema)(input);
};

export type BuildkitTargetOsFamily = typeof buildkitTargetOsFamilySchema.Type;

export type BuildkitDistroOsFamily = typeof buildkitDistroOsFamilySchema.Type;

export type BuildkitPackageManager = typeof buildkitPackageManagerSchema.Type;

export type BuildkitSecretUsePhase = typeof buildkitSecretUsePhaseSchema.Type;

export type BuildkitSecretKind = typeof buildkitSecretKindSchema.Type;

export type BuildkitSecret = typeof buildkitSecretSchema.Type;

export type ResolvedImagePackage = typeof resolvedImagePackageSchema.Type;

export type ResolvedDotfilesPlan = typeof resolvedDotfilesPlanSchema.Type;

export type ResolvedImagePlan = typeof resolvedImagePlanSchema.Type;

export type BuildkitBuildSpec = typeof buildkitBuildSpecSchema.Type;

export type BuildkitOsBuilderCompileInput = typeof buildkitOsBuilderCompileInputSchema.Type;

export type BuildkitOsBuilderCompileResult = typeof buildkitOsBuilderCompileResultSchema.Type;

export interface BuildkitOsBuilder extends OsBuilder {
  readonly buildTool: "buildkit";
  readonly osFamily: BuildkitTargetOsFamily;

  compile(input: OsBuilderCompileInput): Promise<BuildkitOsBuilderCompileResult>;
}
