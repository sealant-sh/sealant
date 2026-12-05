import { Effect, Schema } from "effect";

import { NonEmpty, StrictStruct, TrimmedNonEmpty, Uuid } from "../schema.js";
import { nativeSnapshotArtifactSchema } from "./native-publication.js";
import { workspaceImageProbeSchema } from "./workspace-image-probe.js";
export { workspaceImageProbeSchema } from "./workspace-image-probe.js";

import { workspaceBlueprintSchema, workspaceTargetOsFamilySchema } from "./workspace-blueprint.js";

export const osBuilderIdSchema = Schema.Literals(["nix", "fedora", "arch", "ubuntu", "custom"]);

export const concreteWorkspaceTargetOsFamilySchema = workspaceTargetOsFamilySchema.pick([
  "nix",
  "fedora",
  "arch",
  "ubuntu",
  "custom",
]);

export const osBuilderSupportFailureReasonSchema = Schema.Literals([
  "unsupported-os",
  "unsupported-harness",
  "unsupported-package",
  "unsupported-access-mode",
  "unsupported-runtime-requirement",
]);

export const ociImageBuildArtifactSchema = StrictStruct({
  kind: Schema.Literal("oci-image"),
  name: TrimmedNonEmpty,
  path: Schema.optional(TrimmedNonEmpty),
  reference: Schema.optional(TrimmedNonEmpty),
  loader: Schema.optional(Schema.Literals(["docker-load", "docker-engine", "registry"])),
});

export const filesystemClosureBuildArtifactSchema = StrictStruct({
  kind: Schema.Literal("filesystem-closure"),
  name: TrimmedNonEmpty,
  path: TrimmedNonEmpty,
});

export const manifestBuildArtifactSchema = StrictStruct({
  kind: Schema.Literal("manifest"),
  name: TrimmedNonEmpty,
  path: TrimmedNonEmpty,
  format: Schema.Literals(["json", "yaml"]),
});

export const metadataBuildArtifactSchema = StrictStruct({
  kind: Schema.Literal("metadata"),
  name: TrimmedNonEmpty,
  path: TrimmedNonEmpty,
  format: Schema.Literal("json"),
});

/** Native artifacts carry the exact catalog identity instead of an OCI reference. */
export const nativeSnapshotBuildArtifactSchema = StrictStruct({
  kind: Schema.Literal("boat-native-snapshot"),
  name: NonEmpty,
  publicationId: Uuid,
  snapshot: nativeSnapshotArtifactSchema,
});

/** A MicroVM image is a provider image, never a registry image. */
export const microvmBuildArtifactSchema = StrictStruct({
  kind: Schema.Literal("microvm-image"),
  name: NonEmpty,
  imageArn: NonEmpty,
  imageVersion: NonEmpty,
});

export const buildArtifactSchema = Schema.Union([
  ociImageBuildArtifactSchema,
  nativeSnapshotBuildArtifactSchema,
  microvmBuildArtifactSchema,
  filesystemClosureBuildArtifactSchema,
  manifestBuildArtifactSchema,
  metadataBuildArtifactSchema,
]);

export const osBuilderSupportSchema = Schema.Union([
  StrictStruct({
    supported: Schema.Literal(true),
  }),
  StrictStruct({
    supported: Schema.Literal(false),
    reason: osBuilderSupportFailureReasonSchema,
    message: TrimmedNonEmpty,
  }),
]);

export const osBuilderCompileInputSchema = StrictStruct({
  blueprint: workspaceBlueprintSchema,
});

export const osBuilderCompileMetadataSchema = StrictStruct({
  defaultArtifactName: Schema.optional(TrimmedNonEmpty),
  notes: Schema.Array(TrimmedNonEmpty).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /**
   * Content hash of the resolved build inputs (the rendered Containerfile). Two compiles with the
   * same hash produce identical image content, so a publish whose hash matches an already-published
   * image can be skipped entirely.
   */
  planHash: Schema.optional(TrimmedNonEmpty),
  /**
   * The image probe's answer, read back from the built image. Absent for images built before the
   * probe, and for builders that cannot read the image back (they leave the answer in the image).
   */
  imageProbe: Schema.optional(workspaceImageProbeSchema),
});

export const osBuilderCompileResultSchema = StrictStruct({
  builder: StrictStruct({
    id: osBuilderIdSchema,
    osFamily: concreteWorkspaceTargetOsFamilySchema,
  }),
  artifacts: Schema.Array(buildArtifactSchema).check(Schema.isMinLength(1)),
  metadata: Schema.optional(osBuilderCompileMetadataSchema),
});

export const parseBuildArtifact = (input: unknown): BuildArtifact => {
  return Schema.decodeUnknownSync(buildArtifactSchema)(input);
};

export const parseOsBuilderSupport = (input: unknown): OsBuilderSupport => {
  return Schema.decodeUnknownSync(osBuilderSupportSchema)(input);
};

export const parseOsBuilderCompileInput = (input: unknown): OsBuilderCompileInput => {
  return Schema.decodeUnknownSync(osBuilderCompileInputSchema)(input);
};

export const parseOsBuilderCompileResult = (input: unknown): OsBuilderCompileResult => {
  return Schema.decodeUnknownSync(osBuilderCompileResultSchema)(input);
};

export const parseWorkspaceImageProbe = (input: unknown): WorkspaceImageProbe => {
  return Schema.decodeUnknownSync(workspaceImageProbeSchema)(input);
};

export type OsBuilderId = typeof osBuilderIdSchema.Type;

export type ConcreteWorkspaceTargetOsFamily = typeof concreteWorkspaceTargetOsFamilySchema.Type;

export type OsBuilderSupportFailureReason = typeof osBuilderSupportFailureReasonSchema.Type;

export type OciImageBuildArtifact = typeof ociImageBuildArtifactSchema.Type;

export type FilesystemClosureBuildArtifact = typeof filesystemClosureBuildArtifactSchema.Type;

export type ManifestBuildArtifact = typeof manifestBuildArtifactSchema.Type;

export type MetadataBuildArtifact = typeof metadataBuildArtifactSchema.Type;

export type BuildArtifact = typeof buildArtifactSchema.Type;

export type OsBuilderSupport = typeof osBuilderSupportSchema.Type;

export type OsBuilderCompileInput = typeof osBuilderCompileInputSchema.Type;

export type OsBuilderCompileMetadata = typeof osBuilderCompileMetadataSchema.Type;

export type WorkspaceImageProbe = typeof workspaceImageProbeSchema.Type;

export type OsBuilderCompileResult = typeof osBuilderCompileResultSchema.Type;

export interface OsBuilder {
  readonly id: OsBuilderId;
  readonly osFamily: ConcreteWorkspaceTargetOsFamily;

  supports(input: OsBuilderCompileInput): OsBuilderSupport;
  compile(input: OsBuilderCompileInput): Promise<OsBuilderCompileResult>;
}
