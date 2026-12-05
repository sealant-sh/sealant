/**
 * The wire contract between the cloudflare runtime adapter (control-plane side) and the bridge
 * Worker (deploy/cloudflare). One home, consumed by both ends, versioned explicitly: the bridge
 * rejects a `version` it does not speak instead of guessing.
 *
 * Design constraints the contract encodes:
 *
 *  - Sandboxes can only run images baked into the bridge's deployment (Cloudflare Containers
 *    declare images at deploy time), so `image` is informational — the bridge records what the
 *    control plane *built* and answers with the runtime class it actually launched. Divergence is
 *    visible, never silent.
 *  - There is no shared filesystem, so everything Docker passes as host directories rides inline:
 *    secret env as a map, credential files and dotfiles archives as base64. The transport is the
 *    bridge's authenticated HTTPS; nothing lands in argv or image layers.
 *  - The workspace source is `git` or `capture` — a `mount` source names a path on a filesystem
 *    the sandbox cannot see (the adapter's `supports()` rejects it before this contract is
 *    reached). A capture source (sealantd ADR-0015) mounts nothing: the daemon materialises the
 *    worktree from the session channel onto the sandbox disk, and its credential rides
 *    `secretEnv` like every other secret. `kind` defaults to `git` so a v1 payload still parses.
 */
import { workspaceCaptureHarnessHomeSchema } from "@sealant/validators";
import { NonEmpty, StrictStruct, TrimmedNonEmpty } from "@sealant/validators/schema";
import { Effect, Schema } from "effect";

import { credentialFileInjectionSchema, publishedImageSchema } from "../runtime-adapter.js";

export const BRIDGE_CONTRACT_VERSION = 1;

const envRecordSchema = Schema.Record(Schema.String, Schema.String);

export const bridgeGitSourceSchema = StrictStruct({
  kind: Schema.Literal("git").pipe(Schema.withDecodingDefault(Effect.succeed("git"))),
  url: TrimmedNonEmpty,
  /** Absent means the remote's default branch (sealantd clones HEAD, never assumes `main`). */
  ref: Schema.optional(TrimmedNonEmpty),
  /** HTTP token auth resolved by the worker; never persisted by the bridge. */
  auth: Schema.optional(
    StrictStruct({
      username: TrimmedNonEmpty,
      token: TrimmedNonEmpty,
    }),
  ),
});

export const bridgeCaptureSourceSchema = StrictStruct({
  kind: Schema.Literal("capture"),
  /** The session channel the daemon registers with (`SEALANT_CAPTURE_ENDPOINT`). */
  endpoint: TrimmedNonEmpty,
  /** Absent for a standby executor: the daemon takes the worktree from the channel's plan answer. */
  worktreeId: Schema.optional(TrimmedNonEmpty),
  /** Executor-local directory captured and restored under the daemon's `harness/` subtree. */
  harnessHome: Schema.optional(workspaceCaptureHarnessHomeSchema),
});

// Chosen by `kind`. Git comes last: a payload without `kind` resolves as git, so git is a candidate
// for every source, and a capture payload that is refused should be refused for its own reason.
export const bridgeSourceSchema = Schema.Union([bridgeCaptureSourceSchema, bridgeGitSourceSchema]);

export const bridgeDotfilesSchema = StrictStruct({
  /** The staged manifest.json, verbatim. */
  manifestJson: NonEmpty,
  archives: Schema.Array(
    StrictStruct({
      name: TrimmedNonEmpty,
      contentBase64: NonEmpty,
    }),
  ).check(Schema.isMinLength(1)),
});

export const bridgeLaunchRequestSchema = StrictStruct({
  version: Schema.Literal(BRIDGE_CONTRACT_VERSION),
  /** Deterministic per-run identity: a redelivered launch adopts, never duplicates. */
  runId: TrimmedNonEmpty,
  workspaceId: Schema.optional(TrimmedNonEmpty),
  principalId: Schema.optional(TrimmedNonEmpty),
  source: bridgeSourceSchema,
  /** What the control plane built/published for this blueprint; informational on Cloudflare. */
  image: publishedImageSchema,
  /** Plain launch env (blueprint env, then platform env, then credential env — later wins). */
  env: envRecordSchema,
  /** Secret env: injected into the sandbox environment and seeded into sealantd's redactor. */
  secretEnv: Schema.optional(envRecordSchema),
  credentialFiles: Schema.optional(Schema.Array(credentialFileInjectionSchema)),
  dotfiles: Schema.optional(bridgeDotfilesSchema),
});

export type BridgeLaunchRequest = typeof bridgeLaunchRequestSchema.Type;
/** The wire shape the adapter builds: `source.kind` may be omitted for git (defaulted on parse). */
export type BridgeLaunchRequestInput = typeof bridgeLaunchRequestSchema.Encoded;

export const bridgeLaunchResponseSchema = StrictStruct({
  /** The bridge-side identity of the sandbox (Durable Object id); stop addresses this. */
  resourceId: TrimmedNonEmpty,
  /** Human-readable name the bridge chose (defaults to the resourceId when omitted). */
  reference: Schema.optional(TrimmedNonEmpty),
  status: Schema.Literals(["pending", "running", "ready"]),
  /** The authenticated control endpoint (`wss://…`) proxying to sealantd in the sandbox. */
  controlEndpoint: TrimmedNonEmpty.check(
    Schema.makeFilter((value) => value.startsWith("wss://") || "must be wss://"),
  ),
});

export type BridgeLaunchResponse = typeof bridgeLaunchResponseSchema.Type;

/**
 * How a stop reaches the sandbox. `planned` (the default) sends SIGTERM and leaves the daemon its
 * grace window to flush captures; `fence` destroys the sandbox outright (SIGKILL) and is reserved
 * for confirmed-termination fencing before a replacement claims the worktree.
 */
export const bridgeStopModeSchema = Schema.Literals(["planned", "fence"]);
export type BridgeStopMode = typeof bridgeStopModeSchema.Type;

export const bridgeStopResponseSchema = StrictStruct({
  outcome: Schema.Literals(["stopped", "not-found"]),
});

export type BridgeStopResponse = typeof bridgeStopResponseSchema.Type;

/** Error body every non-2xx bridge response carries (mirrors the API's message convention). */
export const bridgeErrorResponseSchema = StrictStruct({
  message: TrimmedNonEmpty,
});
