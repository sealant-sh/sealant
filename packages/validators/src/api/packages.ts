import { Effect, Schema } from "effect";

import { IsoDateTime, StrictStruct, TrimmedNonEmpty } from "../schema.js";

export const packageTargetOsSchema = Schema.Literals(["arch", "fedora", "nix", "ubuntu"]);

export const packageResolutionStatusSchema = Schema.Literals([
  "resolved",
  "ambiguous",
  "unsupported",
  "not-found",
  "invalid",
]);

export const packageResolutionSourceSchema = Schema.Literals(["cache", "repology", "override"]);

export const packageOsSupportSchema = StrictStruct({
  supported: Schema.Boolean,
  repo: Schema.optional(TrimmedNonEmpty),
  packageName: Schema.optional(TrimmedNonEmpty),
  projectName: Schema.optional(TrimmedNonEmpty),
  version: Schema.optional(TrimmedNonEmpty),
  status: Schema.optional(TrimmedNonEmpty),
});

export const packageResolutionAlternativeSchema = StrictStruct({
  projectName: TrimmedNonEmpty,
});

export const packageResolutionSchema = StrictStruct({
  requested: TrimmedNonEmpty,
  normalized: TrimmedNonEmpty,
  status: packageResolutionStatusSchema,
  source: packageResolutionSourceSchema,
  canonicalId: Schema.optional(TrimmedNonEmpty),
  selectedProject: Schema.optional(TrimmedNonEmpty),
  osSupport: StrictStruct({
    arch: packageOsSupportSchema,
    fedora: packageOsSupportSchema,
    nix: packageOsSupportSchema,
    ubuntu: packageOsSupportSchema,
  }),
  alternatives: Schema.Array(packageResolutionAlternativeSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  fetchedAt: IsoDateTime,
  expiresAt: IsoDateTime,
});

export type PackageTargetOs = typeof packageTargetOsSchema.Type;
export type PackageResolutionStatus = typeof packageResolutionStatusSchema.Type;
export type PackageResolution = typeof packageResolutionSchema.Type;

export const resolvePackageQuerySchema = Schema.Struct({
  query: TrimmedNonEmpty,
  targetOs: packageTargetOsSchema.pipe(Schema.withDecodingDefault(Effect.succeed("fedora"))),
});

export const resolvePackageResponseSchema = packageResolutionSchema;
