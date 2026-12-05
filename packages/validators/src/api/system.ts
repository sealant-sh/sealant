import { Schema } from "effect";

import { NonEmpty } from "../schema.js";

export const indexResponseSchema = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  docsPath: Schema.String,
  openApiPath: Schema.String,
});

export const healthResponseSchema = Schema.Struct({
  status: Schema.Literal("ok"),
});

export const setupStateResponseSchema = Schema.Struct({
  // True while nobody can sign in (zero better-auth accounts); drives the first-run wizard. The
  // seeded SDK owner (usr_local) has no credentials and does not count.
  needsSetup: Schema.Boolean,
  // Null when the API has no WORKSPACE_SSH_GATEWAY_HOST configured. Defaults (22 / "ws") are
  // applied server-side so clients never hardcode them.
  sshGateway: Schema.NullOr(
    Schema.Struct({
      host: NonEmpty,
      port: Schema.Number.check(Schema.isInt()),
      usernamePrefix: NonEmpty,
    }),
  ),
});

export type SetupStateResponse = typeof setupStateResponseSchema.Type;
