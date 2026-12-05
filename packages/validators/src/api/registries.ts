import {
  isOciReference,
  isOciRepository,
  OCI_REFERENCE_MESSAGE,
  OCI_REPOSITORY_MESSAGE,
} from "@sealant/api-contracts";
import { Schema } from "effect";

import { TrimmedNonEmpty, Url } from "../schema.js";

const ociRepositorySchema = TrimmedNonEmpty.check(
  Schema.makeFilter((value) => isOciRepository(value) || `repository ${OCI_REPOSITORY_MESSAGE}`),
);
const ociReferenceSchema = TrimmedNonEmpty.check(
  Schema.makeFilter((value) => isOciReference(value) || `reference ${OCI_REFERENCE_MESSAGE}`),
);

export const registrySummarySchema = Schema.Struct({
  name: Schema.String,
  baseUrl: Url,
  pushRegistry: Schema.String,
  hasBasicAuth: Schema.Boolean,
});

export const registryPingSchema = Schema.Struct({
  name: Schema.String,
  reachable: Schema.Literal(true),
});

export const extensionSchema = Schema.Struct({
  name: Schema.String,
  url: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  endpoints: Schema.Array(Schema.String),
});

export const registryExtensionsSchema = Schema.Struct({
  extensions: Schema.Array(extensionSchema),
});

export const tagsQuerySchema = Schema.Struct({
  repository: ociRepositorySchema,
});

export const tagsResponseSchema = Schema.Struct({
  repository: Schema.String,
  tags: Schema.Array(Schema.String),
});

export const manifestQuerySchema = Schema.Struct({
  repository: ociRepositorySchema,
  reference: ociReferenceSchema,
});

export const manifestResponseSchema = Schema.Struct({
  repository: Schema.String,
  reference: Schema.String,
  digest: Schema.optional(Schema.String),
  contentType: Schema.NullOr(Schema.String),
  manifest: Schema.Unknown,
});
