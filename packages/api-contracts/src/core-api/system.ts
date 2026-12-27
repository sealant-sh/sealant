import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";

const NonEmptyString = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed());

export const systemIndexResponseSchema = Schema.Struct({
  name: NonEmptyString,
  version: NonEmptyString,
  docsPath: NonEmptyString,
  openApiPath: NonEmptyString,
  /**
   * What this control plane can do that an older one cannot, so a client refuses a request it would
   * otherwise send to a server that ignores part of it, and feature-detects instead of reading a
   * version (a self-built control plane reports `0.0.0`). Absent from older control planes:
   * nothing; an absent field: not this one.
   */
  features: Schema.optional(
    Schema.Struct({
      /**
       * Always `false` from this control plane: `user` on the plain exec and session routes is
       * refused. Kept, and kept false, because SDKs from before the as-user routes read `true` as
       * leave to send `user` on the plain routes, which a control plane from before `user` would
       * accept and run as the workspace's own user.
       */
      processUser: Schema.Boolean,
      /**
       * `POST /v1/workspaces/:id/exec-as-user` and `POST /v1/sessions/as-user` exist: a process
       * runs as a person's Linux user there. Whether a given workspace can is its read's
       * `processUser`; one that cannot is refused there (`409`, `user-unsupported`).
       */
      processUserRoutes: Schema.optional(Schema.Boolean),
      /** `POST /v1/workspaces/:id/dotfiles`: a person's dotfiles applied as their user. */
      dotfilesApply: Schema.optional(Schema.Boolean),
      /** `partial: true` on a credentials put: what is connected is written, the rest reported. */
      credentialsPartialPut: Schema.optional(Schema.Boolean),
      /** `pi` and `opencode` on a credentials put. */
      credentialsPiOpencode: Schema.optional(Schema.Boolean),
      /** `ownerMap` on a capture source: an executor whose restore gives each person their files. */
      captureOwnerMap: Schema.optional(Schema.Boolean),
      /**
       * `sshAsOwner` on a create and `DELETE /v1/workspaces/:id/ssh-user`: the SSH gateway runs a
       * workspace's SSH sessions as its owner's own Linux user (their `credentialsHome` uid).
       */
      workspaceSshUser: Schema.optional(Schema.Boolean),
      /** `POST /v1/users/:id/person`: a user's person bound once (what `sshAsOwner` checks). */
      personBinding: Schema.optional(Schema.Boolean),
      /**
       * Removing an SSH key ends the gateway connections opened with it: none opens a new channel
       * or forward once it is removed, and each ends within a minute (the gateway's re-check).
       * From an older control plane they stay open until the workspace stops.
       */
      sshKeyRemovalEndsConnections: Schema.optional(Schema.Boolean),
      /**
       * Each person's default connected account per provider is a choice, not a name: `default`
       * (the SDK's `true`) resolves to it, `PUT /v1/connected-accounts/defaults/:provider` sets
       * it, a connect takes `accountId` and `makeDefault`, and summaries carry `isDefault`.
       */
      connectedAccountDefaults: Schema.optional(Schema.Boolean),
      /**
       * A connect takes `login` and refuses a secret of the other login class, Claude and Codex
       * API keys connect beside a subscription, summaries carry `login`, and the list carries
       * `hasApiKeyHistory`. Without it, `login` on a connect is dropped unread.
       */
      connectedAccountLoginClass: Schema.optional(Schema.Boolean),
      /**
       * `ownerMap` on a capture source is taken on Kubernetes (runc): the Pod lets each person's
       * `sudo` work, and the Kubernetes image builder records the image probe the launch checks.
       */
      kubernetesPersonLayout: Schema.optional(Schema.Boolean),
      /** Credential homes answer placement receipts; a put takes `live`; prune exists. */
      credentialPlacements: Schema.optional(Schema.Boolean),
      /**
       * Claude and Codex API keys are placed: a credentials put writes a Claude key into a home as
       * a file of its own, whose receipt carries `keyPath` and the key's suffix, and a Codex key as
       * Codex's own key file. A `$HOME` launch still refuses a Claude key.
       */
      connectedAccountApiKeys: Schema.optional(Schema.Boolean),
      /**
       * A Claude or Codex API key connects with an `endpoint`, the base URL of a compatible
       * endpoint its requests go to: the summary's `login` carries its `endpointHost`, a placement
       * receipt its `baseUrl`, and inference sends the exchange there. Without it, `endpoint` on
       * a connect is dropped unread.
       */
      connectedAccountEndpoints: Schema.optional(Schema.Boolean),
      /**
       * Inference takes `allowedLogin` and refuses a key when it says `subscription`, answers and
       * errors carry the exchange's `receipt`, and a Claude API key runs inference. Without it,
       * `allowedLogin` is dropped unread.
       */
      inferenceAllowedLogin: Schema.optional(Schema.Boolean),
      /**
       * Inference runs on a connected Antigravity account: `credentials.antigravity`, and a
       * profile's antigravity binding when it has no claude or codex one. Without it,
       * `credentials.antigravity` is dropped unread.
       */
      inferenceAntigravity: Schema.optional(Schema.Boolean),
      /**
       * `POST /v1/workspaces/:id/exec-sync` and `/exec-sync-as-user`: an exec answered in its
       * request once its run settles, with each command's exit and output. Without it, exec and
       * poll the run.
       */
      execSync: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type SystemIndexResponse = typeof systemIndexResponseSchema.Type;

export const systemHealthResponseSchema = Schema.Struct({
  status: Schema.Literal("ok"),
});
export type SystemHealthResponse = typeof systemHealthResponseSchema.Type;

export const setupStateSshGatewaySchema = Schema.Struct({
  host: NonEmptyString,
  // Defaults (22 / "ws") are applied server-side so clients never hardcode them.
  port: Schema.Number,
  usernamePrefix: NonEmptyString,
});
export type SetupStateSshGateway = typeof setupStateSshGatewaySchema.Type;

export const setupStateResponseSchema = Schema.Struct({
  // True while nobody can sign in (zero better-auth accounts); drives the first-run wizard. The
  // seeded SDK owner (usr_local) has no credentials and does not count.
  needsSetup: Schema.Boolean,
  // Null when WORKSPACE_SSH_GATEWAY_HOST is not configured on the API.
  sshGateway: Schema.NullOr(setupStateSshGatewaySchema),
});
export type SetupStateResponse = typeof setupStateResponseSchema.Type;

export class SystemInternalServerError extends Schema.TaggedError<SystemInternalServerError>()(
  "SystemInternalServerError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 500 },
) {
  get isRetryable(): true {
    return true;
  }
}

export const SystemGroup = HttpApiGroup.make("system")
  .add(HttpApiEndpoint.get("getIndex", "/", { success: systemIndexResponseSchema }))
  .add(HttpApiEndpoint.get("health", "/healthz", { success: systemHealthResponseSchema }))
  .add(HttpApiEndpoint.get("ready", "/readyz", { success: systemHealthResponseSchema }))
  .add(
    // Public by design: pre-auth gating in the web app needs it. Exposes only needsSetup and the
    // gateway connect coordinates (host/port/prefix), which every workspace endpoint echoes anyway.
    HttpApiEndpoint.get("getSetupState", "/v1/system/setup-state", {
      success: setupStateResponseSchema,
      error: [SystemInternalServerError],
    }),
  )
  .annotate(OpenApi.Description, "System metadata, health probes, and first-run setup state.");
