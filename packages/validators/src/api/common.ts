import { Schema } from "effect";

import { TrimmedNonEmpty } from "../schema.js";

export const messageResponseSchema = Schema.Struct({
  message: Schema.String,
});

export const registryIdParamsSchema = Schema.Struct({
  registryId: TrimmedNonEmpty,
});
