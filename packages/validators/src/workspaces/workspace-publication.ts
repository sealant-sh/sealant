import { Schema } from "effect";

import { StrictStruct, TrimmedNonEmpty } from "../schema.js";
import { parseMicrovmImageReference } from "./microvm-image-reference.js";
import { nativePublicationSchema } from "./native-publication.js";
import { workspaceImageProbeSchema } from "./workspace-image-probe.js";

/** Actual OCI store coordinates, including the store's content digest. */
export const publishedImageSchema = StrictStruct({
  repository: TrimmedNonEmpty,
  tag: TrimmedNonEmpty,
  reference: TrimmedNonEmpty,
  digestReference: TrimmedNonEmpty,
  digest: TrimmedNonEmpty,
});

/** Facts observed during an OCI or MicroVM build. Missing historical evidence stays unknown. */
export const imageEvidenceSchema = Schema.Struct({
  planHash: Schema.optional(TrimmedNonEmpty),
  imageProbe: Schema.optional(workspaceImageProbeSchema),
});

/** OCI publications retain their real store identity. */
export const ociPublicationSchema = Schema.Struct({
  kind: Schema.Literal("oci"),
  publicationId: TrimmedNonEmpty,
  image: publishedImageSchema,
  evidence: imageEvidenceSchema,
}).check(
  Schema.makeFilter(
    (p) =>
      (/^sha256:[A-Za-z0-9_+.-]+$/.test(p.image.digest) &&
        (p.image.digestReference === p.image.digest ||
          p.image.digestReference.endsWith(`@${p.image.digest}`)) &&
        !p.image.reference.startsWith("boat:") &&
        !p.image.digestReference.startsWith("boat:")) ||
      "Invalid input",
  ),
);

/** MicroVM provider identity is distinct from the compatibility OCI projection. */
export const microvmPublicationSchema = Schema.Struct({
  kind: Schema.Literal("microvm"),
  publicationId: TrimmedNonEmpty,
  image: Schema.Struct({
    imageArn: Schema.String.check(
      Schema.isPattern(/^arn:aws[a-z-]*:lambda:[a-z0-9-]+:\d{12}:microvm-image:[A-Za-z0-9_-]+$/),
    ),
    imageVersion: Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[^:]+$/)),
    planHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  }),
  evidence: imageEvidenceSchema,
});

/** One parsed representation crosses job, runtime and inspection boundaries. */
export const workspacePublicationSchema = Schema.Union([
  ociPublicationSchema,
  microvmPublicationSchema,
  nativePublicationSchema,
]);

/** Registry facts consumed only by OCI adapters. */
export type PublishedImage = typeof publishedImageSchema.Type;
/** Publication accepted by container adapters. */
export type OciPublication = typeof ociPublicationSchema.Type;
/** Publication accepted by the existing MicroVM adapter. */
export type MicrovmPublication = typeof microvmPublicationSchema.Type;
/** Persisted publication retains the artifact kind and its factual evidence. */
export type WorkspacePublication = typeof workspacePublicationSchema.Type;

/** Parse old rows only when they contain complete OCI or the existing MicroVM coordinates. */
export const parseLegacyWorkspacePublication = (input: {
  readonly publicationId: string;
  readonly image: PublishedImage;
  readonly evidence: typeof imageEvidenceSchema.Type;
}): WorkspacePublication => {
  const microvm = parseMicrovmImageReference(input.image.digestReference);
  return microvm === undefined
    ? Schema.decodeUnknownSync(ociPublicationSchema)({ kind: "oci", ...input })
    : Schema.decodeUnknownSync(microvmPublicationSchema)({
        kind: "microvm",
        publicationId: input.publicationId,
        image: {
          ...microvm,
          planHash: input.evidence.planHash ?? input.image.digest.replace(/^sha256:/, ""),
        },
        evidence: input.evidence,
      });
};

/** Parse tagged rows and the complete historical image projection at the repository boundary. */
export const parsePersistedWorkspacePublication = (row: {
  readonly id: string;
  readonly publication: unknown;
  readonly publicationId: string | null;
  readonly repository: string;
  readonly tag: string;
  readonly publishedReference: string | null;
  readonly publishedDigestReference: string | null;
  readonly publishedDigest: string | null;
  readonly evidence: typeof imageEvidenceSchema.Type;
}): WorkspacePublication | null => {
  if (row.publication != null) {
    const publication = Schema.decodeUnknownSync(workspacePublicationSchema)(row.publication);
    if (row.publicationId !== publication.publicationId)
      throw new Error("Publication identity mismatch.");
    return publication;
  }
  if (row.publicationId !== null) throw new Error("Publication identity without a publication.");
  if (
    row.publishedReference === null &&
    row.publishedDigestReference === null &&
    row.publishedDigest === null
  )
    return null;
  return parseLegacyWorkspacePublication({
    publicationId: row.id,
    image: Schema.decodeUnknownSync(publishedImageSchema)({
      repository: row.repository,
      tag: row.tag,
      reference: row.publishedReference,
      digestReference: row.publishedDigestReference,
      digest: row.publishedDigest,
    }),
    evidence: row.evidence,
  });
};
