import { captureOwnerMapProblems } from "@sealant/api-contracts/capture-owner-map";
import {
  brokeredSecretsProblems,
  networkPolicyProblems,
} from "@sealant/api-contracts/network-policy";
import {
  formatWorkspaceEnvIssue,
  parseWorkspaceEnv,
  WORKSPACE_ENV_NAME_PATTERN,
} from "@sealant/api-contracts/workspace-environment";
import { Effect, Option, Schema } from "effect";

import { NonEmpty, StrictStruct, TrimmedNonEmpty, Url, Uuid } from "../schema.js";
import { runtimeAdapterIds } from "./runtime-adapter-ids.js";

export const workspaceBlueprintVersion = "1" as const;

export const workspaceSourceProviderSchema = Schema.Literals(["github", "gitlab", "generic"]);

export const workspaceHarnessIdSchema = Schema.Literals([
  "opencode",
  "codex",
  "claude-code",
  "pi",
  "antigravity",
]);

export const workspaceInputPurposeSchema = Schema.Literals(["config", "dotfiles", "bootstrap"]);

export const workspaceShellSchema = Schema.Literals(["sh", "bash"]);

export const workspaceLoginShellSchema = Schema.Literals(["bash", "zsh", "fish"]);

export const workspaceDotfilesManagerSchema = Schema.Literals(["auto", "chezmoi", "stow", "copy"]);

export const workspaceDotfilesTargetSchema = Schema.Literals(["home", "config"]);

export const workspacePersistenceSchema = Schema.Literals(["ephemeral", "persistent"]);
export const workspaceOciRuntimeSchema = Schema.Literals(["runc", "runsc"]);

export const workspaceTargetOsFamilySchema = Schema.Literals([
  "auto",
  "nix",
  "fedora",
  "arch",
  "ubuntu",
  // A caller-supplied base image instead of a managed distro family; requires target.os.baseImage.
  "custom",
]);
export const workspaceTargetOsModeSchema = Schema.Literals(["prefer", "require"]);
export const workspaceTargetRuntimeFamilySchema = Schema.Literals(["auto", ...runtimeAdapterIds]);
export const workspaceTargetRuntimeModeSchema = Schema.Literals(["prefer", "require"]);

const nonEmptyStringSchema = TrimmedNonEmpty;

export const workspaceGitSourceSchema = StrictStruct({
  kind: Schema.Literal("git").pipe(Schema.withDecodingDefault(Effect.succeed("git"))),
  provider: workspaceSourceProviderSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("generic")),
  ),
  url: Url,
  // Absent means the remote's default branch — never assume `main`; sealantd clones HEAD.
  ref: Schema.optional(nonEmptyStringSchema),
  authRef: Schema.optional(nonEmptyStringSchema),
});

// An absolute, normalized path: no relative segments, no trailing slash tricks. This is a SHAPE
// check only — allowlist policy (which roots are mountable) is enforced by the control plane, not
// here, because policy is deployment configuration.
const absoluteNormalizedPathSchema = (label: string) =>
  nonEmptyStringSchema.check(
    Schema.makeFilter((value) => value.startsWith("/") || `${label} must be absolute`),
    Schema.makeFilter(
      (value) =>
        value.split("/").every((segment) => segment !== "." && segment !== "..") ||
        `${label} must not contain '.' or '..' segments`,
    ),
    Schema.makeFilter(
      (value) =>
        (!value.includes("//") && (value === "/" ? true : !value.endsWith("/"))) ||
        `${label} must be normalized (no '//', no trailing slash)`,
    ),
    Schema.makeFilter((value) => value !== "/" || `${label} must not be the filesystem root`),
  );

export const workspaceHostPathSchema = absoluteNormalizedPathSchema("host path");
export const workspaceMountPathSchema = absoluteNormalizedPathSchema("mount path");

/**
 * Executor-local harness state root for capture workspaces. Unlike legacy host-path schemas, this
 * rejects surrounding whitespace and control characters instead of trimming the caller's value.
 */
export const workspaceCaptureHarnessHomeSchema = Schema.String.check(
  Schema.isMinLength(1, { message: "capture harness home must not be empty" }),
  Schema.makeFilter(
    (value) =>
      value.trim() === value || "capture harness home must not have leading or trailing whitespace",
  ),
  Schema.makeFilter(
    (value) =>
      Array.from(value).every((character) => {
        const codePoint = character.codePointAt(0);
        return codePoint !== undefined && codePoint > 0x1f && codePoint !== 0x7f;
      }) || "capture harness home must not contain control characters",
  ),
  Schema.makeFilter((value) => value.startsWith("/") || "capture harness home must be absolute"),
  Schema.makeFilter(
    (value) =>
      value.split("/").every((segment) => segment !== "." && segment !== "..") ||
      "capture harness home must not contain '.' or '..' segments",
  ),
  Schema.makeFilter(
    (value) =>
      (!value.includes("//") && (value === "/" ? true : !value.endsWith("/"))) ||
      "capture harness home must be normalized (no '//', no trailing slash)",
  ),
  Schema.makeFilter(
    (value) => value !== "/" || "capture harness home must not be the filesystem root",
  ),
);

/**
 * A workspace sourced from a CALLER-OWNED host directory bind-mounted at the runtime working
 * directory instead of a fresh clone. The platform treats the path as caller-owned: writes persist
 * across workspace stop/restart/expiry and the path is never reprovisioned or deleted. The daemon
 * boots with `SEALANT_WORKSPACE_SOURCE=mount` and skips its clone-or-reset path entirely.
 */
export const workspaceMountSourceSchema = StrictStruct({
  kind: Schema.Literal("mount"),
  hostPath: workspaceHostPathSchema,
});

/**
 * A STANDBY workspace (sealantd ADR-0014): the caller-owned ROOT directory (a project's worktrees
 * directory) is mounted at a hidden path, and the working directory does not exist until the
 * caller binds it to one subdirectory of the root — at first use, after the container is already
 * running. Neither Docker nor Kubernetes can add a mount to a running container; this is what lets
 * a pool of ready workspaces serve ANY worktree of a project. Same allowlist as a mount source.
 */
export const workspaceStandbySourceSchema = StrictStruct({
  kind: Schema.Literal("standby"),
  rootPath: workspaceHostPathSchema,
});

/**
 * A CAPTURE workspace (sealantd ADR-0015): nothing is mounted and nothing is cloned by the
 * platform. The daemon boots with `SEALANT_WORKSPACE_SOURCE=capture`, fetches the worktree's head
 * plan from the session channel at `endpoint`, materialises it onto the executor's own disk and
 * claims the lease — so the working directory is the container's own storage (an `emptyDir` on
 * Kubernetes, the sandbox disk on Cloudflare) and the work product lives in captures the daemon
 * ships back over the channel. The session credential is NOT part of the blueprint: it travels
 * once, through the secret env channel, as `SEALANT_CAPTURE_TOKEN` (`captureToken` on the create
 * request). `platform` is a caller hint recorded for placement and pickup bookkeeping; the daemon
 * never sees it. `worktreeId` is optional: a standby executor is launched before any worktree
 * exists and is bound to one at claim, so the daemon takes the id from the channel's plan answer
 * when the source names none.
 */
/** One or more PEM `CERTIFICATE` blocks; bounded so a blueprint stays a small document. */
const pemBundleSchema = Schema.String.check(
  Schema.isMaxLength(64 * 1024, { message: "CA bundle must be at most 64 KiB" }),
  Schema.makeFilter(
    (value) =>
      value.includes("-----BEGIN CERTIFICATE-----") ||
      "CA bundle must hold at least one PEM CERTIFICATE block",
  ),
);

/**
 * How the executor dials the session channel and its object URLs (sealantd ADR-0015
 * "Transport"). Absent, the daemon requires HTTPS with a certificate the public roots verify, and
 * refuses to boot otherwise. `plaintext` is the launcher's statement that the network between the
 * executor and the channel is private; the two bundles replace the roots for the channel and for
 * object URLs. Certificates are public material, so they travel in the blueprint.
 */
export const workspaceCaptureTransportSchema = StrictStruct({
  plaintext: Schema.optional(Schema.Boolean),
  channelCaPem: Schema.optional(pemBundleSchema),
  objectCaPem: Schema.optional(pemBundleSchema),
});

/**
 * Who owns what a capture restore writes (sealantd ADR-0015 "Per-person saved directories", Mend's
 * ADR 0016 decision 8), delivered as `SEALANT_CAPTURE_OWNER_MAP`. Each person's saved directory
 * (`<harness home>/people/<id>/`) comes back as theirs, the worktree as the group's, and a map that
 * names anyone makes the executor a per-person one: its daemon leaves no-new-privileges unset, so
 * every person's `sudo` works. Checked on every parse by `captureOwnerMapProblems`: gid 40000, uids
 * in 40001–49999, ids that are directory names, no id or uid twice, at most 256 people.
 */
export const workspaceCaptureOwnerMapSchema = StrictStruct({
  gid: Schema.Int,
  worktreeUid: Schema.Int,
  people: Schema.Array(
    StrictStruct({
      id: Schema.String,
      uid: Schema.Int,
    }),
  ),
}).check(Schema.makeFilter((value) => captureOwnerMapProblems(value)));

export type WorkspaceCaptureOwnerMap = typeof workspaceCaptureOwnerMapSchema.Type;

export const workspaceCaptureSourceSchema = StrictStruct({
  kind: Schema.Literal("capture"),
  /** The session channel the daemon registers with (`SEALANT_CAPTURE_ENDPOINT`). */
  endpoint: Url,
  /**
   * The worktree whose captures this workspace materialises and extends. Absent for a standby
   * executor: the channel's plan answer names the worktree the executor is bound to at claim.
   */
  worktreeId: Schema.optional(nonEmptyStringSchema),
  /** Executor-local directory captured and restored under the daemon's `harness/` subtree. */
  harnessHome: Schema.optional(workspaceCaptureHarnessHomeSchema),
  platform: Schema.optional(nonEmptyStringSchema),
  transport: Schema.optional(workspaceCaptureTransportSchema),
  /**
   * Who owns what the restore writes; absent, everything is restored root's as before and the
   * executor keeps no-new-privileges. Fixed for the executor's life: the daemon reads it at boot,
   * so a standby's claim (`capture.replan`) and a recovery restore under the map it booted with.
   */
  ownerMap: Schema.optional(workspaceCaptureOwnerMapSchema),
});

// A source is chosen by its `kind`. Git comes last: its `kind` may be omitted (legacy payloads rely
// on the default), so it is a candidate for every source, and a source of another kind that is
// refused should be refused for its own reason, not for not being git.
export const workspaceSourceSchema = Schema.Union([
  workspaceMountSourceSchema,
  workspaceStandbySourceSchema,
  workspaceCaptureSourceSchema,
  workspaceGitSourceSchema,
]);

/**
 * An ADDITIONAL caller-owned host directory bind-mounted beside the primary source — sibling
 * repositories, reference clones, scratch material. Read-only by default: extra mounts widen what
 * the workspace can see, not where its work product lands. Like the primary mount, the host path
 * is caller-owned — never reprovisioned, never cleaned. Shape only, as above; the control plane
 * enforces allowlist policy plus overlap rules against the resolved working directory (which only
 * it can see, because runtime defaults resolve at parse time).
 */
export const workspaceExtraMountSchema = StrictStruct({
  hostPath: workspaceHostPathSchema,
  mountPath: workspaceMountPathSchema,
  readOnly: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Bindable (sealantd ADR-0014): `hostPath` is a ROOT mounted at a hidden path, and `mountPath`
   * becomes a symlink the caller points at one of the root's subdirectories after launch. A
   * sibling repository's worktrees directory, bound to one worktree at first use.
   */
  bindable: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});

/** One live binding on a standby or bindable mount: `mountPath` points at `<root>/<subpath>`. */
export const workspaceBindSchema = StrictStruct({
  mountPath: workspaceMountPathSchema,
  subpath: TrimmedNonEmpty.check(
    Schema.makeFilter((value) => !value.startsWith("/") || "subpath must be relative"),
    Schema.makeFilter(
      (value) =>
        value.split("/").every((s) => s !== "" && s !== "." && s !== "..") ||
        "subpath must not contain empty, '.' or '..' segments",
    ),
  ),
});
export type WorkspaceBind = typeof workspaceBindSchema.Type;

export const workspaceInputSourceSchema = StrictStruct({
  id: nonEmptyStringSchema,
  kind: Schema.Literal("git").pipe(Schema.withDecodingDefault(Effect.succeed("git"))),
  purpose: workspaceInputPurposeSchema,
  provider: workspaceSourceProviderSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("generic")),
  ),
  url: Url,
  // Absent means the remote's default branch — never assume `main`, same as the workspace source.
  ref: Schema.optional(nonEmptyStringSchema),
  authRef: Schema.optional(nonEmptyStringSchema),
  mountPath: Schema.optional(nonEmptyStringSchema),
});

export const workspaceHarnessSchema = StrictStruct({
  id: workspaceHarnessIdSchema,
  profile: Schema.optional(nonEmptyStringSchema),
});

export const workspaceSshAccessSchema = StrictStruct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  listenPort: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(65535),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(2222))),
  authorizedKeysRef: Schema.optional(nonEmptyStringSchema),
});

export const workspaceAccessSchema = StrictStruct({
  ssh: workspaceSshAccessSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});

export const workspacePackageRequestSchema = StrictStruct({
  id: nonEmptyStringSchema,
  version: Schema.optional(nonEmptyStringSchema),
});

export const workspaceDockerServiceSchema = StrictStruct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});

export const workspaceServicesSchema = StrictStruct({
  docker: Schema.optional(workspaceDockerServiceSchema),
});

export const workspaceToolingSchema = StrictStruct({
  packages: Schema.Array(workspacePackageRequestSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  services: Schema.optional(workspaceServicesSchema),
});

export const workspaceCustomizationSchema = StrictStruct({
  defaultShell: workspaceLoginShellSchema.pipe(Schema.withDecodingDefault(Effect.succeed("bash"))),
  dotfilesManager: workspaceDotfilesManagerSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("auto")),
  ),
  dotfilesTarget: workspaceDotfilesTargetSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("home")),
  ),
  applyDotfiles: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  dotfilesBootstrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  dotfilesBootstrapCommand: Schema.optional(nonEmptyStringSchema),
  // Bakes + launches the sealantd runtime daemon. Optional and defaults to disabled when absent,
  // so existing blueprints/callers stay source-compatible and the disabled build path renders
  // byte-identically to before.
  enableSealantd: Schema.optional(Schema.Boolean),
});

export const workspaceCommandStepSchema = StrictStruct({
  id: Schema.optional(nonEmptyStringSchema),
  run: nonEmptyStringSchema,
  shell: workspaceShellSchema.pipe(Schema.withDecodingDefault(Effect.succeed("bash"))),
  workingDirectory: Schema.optional(nonEmptyStringSchema),
});

export const workspaceStartupForegroundSchema = Schema.Union([
  StrictStruct({
    kind: Schema.Literal("harness"),
  }),
  StrictStruct({
    kind: Schema.Literal("command"),
    run: nonEmptyStringSchema,
    shell: workspaceShellSchema.pipe(Schema.withDecodingDefault(Effect.succeed("bash"))),
    workingDirectory: Schema.optional(nonEmptyStringSchema),
  }),
]).pipe(Schema.withDecodingDefault(Effect.succeed({ kind: "harness" as const })));

export const workspaceLifecycleSchema = StrictStruct({
  setup: Schema.Array(workspaceCommandStepSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  startup: StrictStruct({
    steps: Schema.Array(workspaceCommandStepSchema).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    foreground: workspaceStartupForegroundSchema,
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});

export const workspaceSpecNetworkSchema = StrictStruct({
  outbound: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Whether the workspace may reach the cloud instance metadata address (169.254.169.254, and
   * fd00:ec2::254 over IPv6). Off by default: on a cloud host it hands out the instance's
   * credentials, so the Docker runtime refuses a connection to it at once, from the workspace
   * and from its Docker service, and drops the workspace's `NET_RAW`. True only for a workspace
   * that genuinely needs it.
   */
  cloudMetadata: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});

export const workspaceCredentialProviderSchema = Schema.Literals([
  "claude",
  "codex",
  "github",
  "antigravity",
  "pi",
  "opencode",
]);

// Opaque connected-account pointer (`connected-account:<id>`), resolved and decrypted by the
// worker just before launch. Blueprints never carry credential material itself.
export const workspaceCredentialRefSchema = StrictStruct({
  provider: workspaceCredentialProviderSchema,
  ref: nonEmptyStringSchema,
});

/**
 * A caller-provided dotfiles archive: a gzipped tar the daemon extracts and applies at boot
 * through the same manager dispatch as a cloned repo. This is the transport for callers that
 * resolve dotfiles host-side (a checkout cloned with the caller's own ssh identity, or a scanned
 * selection of home files) instead of handing the workspace a URL plus credentials. Applied in
 * order, after any repo-based dotfiles.
 */
export const workspaceDotfilesArchiveSchema = StrictStruct({
  // base64 of a .tar.gz; ~5.6MB of base64 ≈ 4MB decoded. Dotfiles are text — anything larger
  // is almost certainly a mistake (bundled binaries, a .git directory) and deserves a loud no.
  data: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(6 * 1024 * 1024),
    Schema.isPattern(/^[A-Za-z0-9+/]+={0,2}$/, { message: "data must be base64" }),
  ),
  manager: Schema.optional(workspaceDotfilesManagerSchema),
  target: Schema.optional(workspaceDotfilesTargetSchema),
  bootstrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  bootstrapCommand: Schema.optional(nonEmptyStringSchema),
});

/**
 * Caller-owned workspace environment, validated against the public policy in
 * `@sealant/api-contracts/workspace-environment` on EVERY parse — create, worker execution, and
 * restart alike (stored pre-feature specs simply decode to the empty default). Distinct from the
 * legacy `env` field below, which predates the policy and keeps its unrestricted semantics for
 * stored-spec compatibility; new callers and the fluent SDK use only `userEnv`.
 */
export const workspaceUserEnvSchema = Schema.Record(Schema.String, Schema.String)
  .check(
    Schema.makeFilter((value) => {
      const result = parseWorkspaceEnv(value);
      return result.ok || result.issues.map(formatWorkspaceEnvIssue);
    }),
  )
  .pipe(Schema.withDecodingDefault(Effect.succeed({})));

/**
 * A Kubernetes object name (DNS-1123 subdomain). These are OBJECT names, not env names — a
 * cluster env source points at a whole Secret/ConfigMap; the platform worker resolves its keys
 * at workspace creation (cluster-env-sources design).
 */
const clusterObjectNameSchema = TrimmedNonEmpty.check(
  Schema.isMaxLength(253),
  Schema.isPattern(/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/, {
    message: "must be a DNS-1123 subdomain name",
  }),
);

/**
 * One cluster env source: a Kubernetes Secret or ConfigMap in the platform's workspaces
 * namespace, opted in for workspace use with the `sealant.sh/workspace-env: "true"` label.
 * Ordered list, last wins across kinds. Resolved by the WORKER at workspace creation (never
 * kubelet `envFrom`): ConfigMap keys join the plain env list ahead of caller env, Secret keys
 * ride the transient secret channel as its lowest-precedence layer — so explicit env and
 * platform/channel names always win, and secret values seed the output redactor. Kubernetes
 * runtimes only: every other runtime refuses at create time (`runtime-env-references-unsupported`).
 */
export const workspaceEnvFromSourceSchema = StrictStruct({
  kind: Schema.Literals(["secret", "configmap"]),
  name: clusterObjectNameSchema,
});

export const workspaceSpecKubernetesSchema = StrictStruct({
  /**
   * ServiceAccount the workspace Pod runs under — an explicit TRUST GRANT (IRSA/Workload
   * Identity hands the session agent that role for the whole session). Honored only against
   * the install's allowlist (`SEALANT_K8S_ALLOWED_WORKSPACE_SERVICE_ACCOUNTS`); names outside
   * it fail the launch readable. `automountServiceAccountToken` stays false regardless.
   */
  serviceAccountName: Schema.optional(clusterObjectNameSchema),
});

/**
 * The home a launch writes its logins into, instead of `$HOME` and the environment
 * (docs/connected-accounts-design.md §6d): a person's home that may not exist yet (its user is made
 * after the launch), so the launch makes it, owned by `uid`:`gid` with mode 0700, and writes every
 * login there owned by them, GitHub as `.config/gh/hosts.yml`. An absolute, normalised path outside
 * `/workspace`; the control plane checks it at create.
 */
export const workspaceCredentialsHomeSchema = StrictStruct({
  path: nonEmptyStringSchema,
  uid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  gid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type WorkspaceCredentialsHome = typeof workspaceCredentialsHomeSchema.Type;

/**
 * The LEGACY `runtime.env`: unrestricted values and names (platform names included) for stored
 * specs, but every name an environment variable name. A name holding `=` would split on the
 * runtime's side (`docker run -e NAME=VALUE`) into another variable than the one checked, so it
 * is refused on every parse, without echoing the name.
 */
export const workspaceLegacyEnvSchema = Schema.Record(Schema.String, Schema.String)
  .check(
    Schema.makeFilter((value) => {
      const invalid = Object.keys(value).filter((name) => !WORKSPACE_ENV_NAME_PATTERN.test(name));
      return (
        invalid.length === 0 ||
        `runtime.env names must match [A-Za-z_][A-Za-z0-9_]* (${invalid.length} do not)`
      );
    }),
  )
  .pipe(Schema.withDecodingDefault(Effect.succeed({})));

/**
 * `"none"`: the caller's statement, made at create and kept for the workspace's life (a restart
 * reads the same spec), that this workspace will never be linked to project resources
 * (`POST /v1/resource-domains/:id/links`). A runtime that needs standing infrastructure for a
 * workspace to reach resources then builds none of it: on Boat the run gets no resource gateway,
 * tunnel or in-VM resolver, and a later link of the workspace is refused
 * (`ResourceWorkspaceWithoutResourcesError`). Docker and Kubernetes attach resources to a running
 * workspace, so they do not enforce it: a later link works as it does without the option. Absent:
 * the workspace may be linked, as before the option existed.
 */
export const workspaceResourcesSchema = Schema.Literal("none");
export type WorkspaceResources = typeof workspaceResourcesSchema.Type;

/**
 * The channels the caller serves the executor in its control scope (`controlScope`, mounted at
 * `/run/sealant`), and so what the runtime connects them to. `host-vm` always relays both (vsock
 * 1025 and 1027) and needs neither flag. On `docker`:
 *
 *  - `capture`: sealantd sends its captures and presigned object requests to
 *    `/run/sealant/capture.sock` (`SEALANT_CAPTURE_DIAL`) instead of over the network, so a
 *    workspace behind its egress proxy still reaches the capture store, and a recovery has the
 *    only channel it needs.
 *  - `session`: the workspace's processes, not only root, can reach `/run/sealant/session.sock`:
 *    `/run/sealant` is searchable (0711) but not listable, and `control.sock` stays sealantd's
 *    alone (0600).
 *
 * Refused on a runtime with no control directory. Kept for the workspace's life (a restart reads
 * the same spec).
 */
export const workspaceExecutorSocketsSchema = StrictStruct({
  capture: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  session: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type WorkspaceExecutorSockets = typeof workspaceExecutorSocketsSchema.Type;

/** Whether a spec asks for any channel in the executor's control scope (`executorSockets`). */
export const wantsExecutorSockets = (sockets: WorkspaceExecutorSockets | undefined): boolean =>
  sockets?.capture === true || sockets?.session === true;

export const workspaceSpecRuntimeSchema = StrictStruct({
  env: workspaceLegacyEnvSchema,
  userEnv: workspaceUserEnvSchema,
  credentialRefs: Schema.Array(workspaceCredentialRefSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  credentialsHome: Schema.optional(workspaceCredentialsHomeSchema),
  dotfilesArchives: Schema.Array(workspaceDotfilesArchiveSchema)
    .check(Schema.isMaxLength(4))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  workspaceRoot: nonEmptyStringSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("/workspace")),
  ),
  workingDirectory: nonEmptyStringSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("/workspace/repo")),
  ),
  persistence: workspacePersistenceSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("ephemeral")),
  ),
  ociRuntime: workspaceOciRuntimeSchema.pipe(Schema.withDecodingDefault(Effect.succeed("runc"))),
  network: workspaceSpecNetworkSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  envFrom: Schema.Array(workspaceEnvFromSourceSchema)
    .check(Schema.isMaxLength(16))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  kubernetes: workspaceSpecKubernetesSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  resources: Schema.optional(workspaceResourcesSchema),
  executorSockets: Schema.optional(workspaceExecutorSocketsSchema),
  /**
   * The stored Boat account (`POST /v1/boat-accounts`) the workspace's VMs run in and are billed
   * to. Only for a workspace that requires the Boat runtime. Absent: the install's default Boat
   * account, the env key. Kept for the workspace's life, so a restart runs in the same account.
   */
  boatAccountId: Schema.optional(Uuid),
  /**
   * Paired personal compute node id (`mend node`, ADR 0030) to run this workspace on. Strictly
   * owner-scoped: enforced against `ownerUserId` at create and launch time.
   */
  nodeId: Schema.optional(nonEmptyStringSchema),
  /**
   * Local runtime family requested on the paired compute node (`docker` or `host-vm`). When set to
   * `host-vm`, launch fails closed (`unsupported-runtime`) if the node does not advertise `host-vm`.
   */
  nodeRuntime: Schema.optional(Schema.Literals(["docker", "host-vm"])),
  /**
   * Organization id authorizing access to an `organization`-scoped paired compute node. Ignored
   * for `personal` nodes, which always enforce strict single-owner (`ownerUserId`) isolation.
   */
  nodeOrganizationId: Schema.optional(nonEmptyStringSchema),
});

export type WorkspaceEnvFromSource = typeof workspaceEnvFromSourceSchema.Type;

export const workspaceTargetOsSchema = StrictStruct({
  family: workspaceTargetOsFamilySchema.pipe(Schema.withDecodingDefault(Effect.succeed("auto"))),
  mode: workspaceTargetOsModeSchema.pipe(Schema.withDecodingDefault(Effect.succeed("prefer"))),
  /**
   * Arbitrary OCI image reference the workspace image is built FROM instead of a managed
   * distro base. Only meaningful (and required) with family "custom": distro package installs
   * are skipped and the build overlays only sealantd + the harness CLIs + the static socat
   * relay. Contract: any Linux base (amd64/arm64) with a POSIX shell; node >= the harness
   * floor for node-based harness CLIs; git for clone/mount sources.
   */
  baseImage: Schema.optional(TrimmedNonEmpty),
}).check(
  Schema.makeFilter(
    (os) =>
      (os.family === "custom") === (os.baseImage !== undefined) ||
      'target.os.baseImage is required when family is "custom" (and only then).',
  ),
);

export const workspaceTargetRuntimeSchema = StrictStruct({
  family: workspaceTargetRuntimeFamilySchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("auto")),
  ),
  mode: workspaceTargetRuntimeModeSchema.pipe(Schema.withDecodingDefault(Effect.succeed("prefer"))),
});

export const workspaceTargetSchema = StrictStruct({
  os: workspaceTargetOsSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  runtime: workspaceTargetRuntimeSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});

const portSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(65_535),
);

/**
 * The workspace's network policy (workspace isolation architecture §8.4): `standard` (public
 * internet less private, metadata and host addresses) or `restricted` (only what it lists). Its
 * rules are the shared `networkPolicyProblems`', checked on every parse.
 */
export const workspaceNetworkPolicySchema = StrictStruct({
  mode: Schema.Literals(["standard", "restricted"]),
  policyHash: nonEmptyStringSchema,
  sourcePolicyId: Schema.optional(nonEmptyStringSchema),
  sourcePolicyRevision: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  requireVmIsolation: Schema.optional(Schema.Boolean),
  allowHosts: Schema.optional(
    Schema.Array(
      StrictStruct({
        host: nonEmptyStringSchema,
        ports: Schema.optional(Schema.Array(portSchema)),
        inspectTls: Schema.optional(Schema.Boolean),
        methods: Schema.optional(Schema.Array(nonEmptyStringSchema)),
        pathPrefixes: Schema.optional(Schema.Array(nonEmptyStringSchema)),
      }),
    ),
  ),
  allowMirrors: Schema.optional(
    Schema.Array(
      StrictStruct({
        name: Schema.Literals(["npm", "docker"]),
        host: nonEmptyStringSchema,
        port: portSchema,
      }),
    ),
  ),
  allowResources: Schema.optional(
    Schema.Array(
      StrictStruct({
        name: nonEmptyStringSchema,
        host: nonEmptyStringSchema,
        port: portSchema,
        guestIp: nonEmptyStringSchema,
      }),
    ),
  ),
}).check(Schema.makeFilter((value) => networkPolicyProblems(value)));

export type WorkspaceNetworkPolicy = typeof workspaceNetworkPolicySchema.Type;

/**
 * Project secrets the workspace never holds: it reads `placeholder` from `name`, and its egress
 * proxy puts the real value (resolved by `secretRef`, never in the blueprint) into `headerName`
 * only on HTTPS to one of `bindHosts`. Rules: the shared `brokeredSecretsProblems`.
 */
export const workspaceBrokeredSecretsSchema = Schema.Array(
  StrictStruct({
    secretId: nonEmptyStringSchema,
    name: nonEmptyStringSchema,
    placeholder: NonEmpty,
    secretRef: nonEmptyStringSchema,
    headerName: NonEmpty,
    bindHosts: Schema.Array(NonEmpty),
    methods: Schema.optional(Schema.Array(nonEmptyStringSchema)),
    pathPrefixes: Schema.optional(Schema.Array(nonEmptyStringSchema)),
  }),
).check(Schema.makeFilter((value) => brokeredSecretsProblems(value)));

type WorkspaceBrokeredSecretList = typeof workspaceBrokeredSecretsSchema.Type;
export type WorkspaceBrokeredSecret = WorkspaceBrokeredSecretList[number];

/** The blueprint's fields, for a contract that is a blueprint with more beside it. */
export const workspaceBlueprintFields = {
  version: Schema.Literal(workspaceBlueprintVersion).pipe(
    Schema.withDecodingDefault(Effect.succeed(workspaceBlueprintVersion)),
  ),
  sources: StrictStruct({
    workspace: workspaceSourceSchema,
    inputs: Schema.Array(workspaceInputSourceSchema).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    mounts: Schema.Array(workspaceExtraMountSchema).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
  }),
  harness: workspaceHarnessSchema,
  access: workspaceAccessSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  tooling: workspaceToolingSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  customization: workspaceCustomizationSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  lifecycle: workspaceLifecycleSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  runtime: workspaceSpecRuntimeSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  target: workspaceTargetSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  networkPolicy: Schema.optional(workspaceNetworkPolicySchema),
  brokeredSecrets: Schema.optional(workspaceBrokeredSecretsSchema),
};

/** A brokered secret's variable must not also be set by the spec's env. */
export const brokeredSecretsNotInEnv = Schema.makeFilter<{
  readonly runtime: {
    readonly env: Readonly<Record<string, string>>;
    readonly userEnv: Readonly<Record<string, string>>;
  };
  readonly brokeredSecrets?: WorkspaceBrokeredSecretList | undefined;
}>((blueprint) => {
  // The workspace reads each placeholder from its variable: a variable the spec also sets would
  // be ambiguous, and whichever value won, one of them would be lost.
  const setByEnv = new Set([
    ...Object.keys(blueprint.runtime.env),
    ...Object.keys(blueprint.runtime.userEnv),
  ]);
  return (blueprint.brokeredSecrets ?? [])
    .filter((secret) => setByEnv.has(secret.name))
    .map(
      (secret) =>
        `brokeredSecrets \`${secret.secretId}\`: ${secret.name} is also set in runtime.env or runtime.userEnv`,
    );
});

export const workspaceBlueprintSchema =
  StrictStruct(workspaceBlueprintFields).check(brokeredSecretsNotInEnv);

export type WorkspaceBlueprint = typeof workspaceBlueprintSchema.Type;

const storedResourcesSchema = Schema.Struct({
  runtime: Schema.optional(Schema.Struct({ resources: Schema.optional(workspaceResourcesSchema) })),
  target: Schema.optional(
    Schema.Struct({
      runtime: Schema.optional(
        Schema.Struct({ family: Schema.optional(workspaceTargetRuntimeFamilySchema) }),
      ),
    }),
  ),
});

/**
 * What a stored spec says about linking its workspace to resources: the `runtime.resources` it was
 * created with and the runtime family it requires (`auto` when it names none). Reads only those
 * two fields, so a spec stored by an older control plane answers too; `undefined` when the stored
 * value is not a spec at all.
 */
export const storedWorkspaceResources = (
  spec: unknown,
):
  | {
      readonly resources: WorkspaceResources | undefined;
      readonly family: typeof workspaceTargetRuntimeFamilySchema.Type;
    }
  | undefined => {
  const parsed = decodeStoredResources(spec);
  return Option.isSome(parsed)
    ? {
        resources: parsed.value.runtime?.resources,
        family: parsed.value.target?.runtime?.family ?? "auto",
      }
    : undefined;
};

const decodeStoredResources = Schema.decodeUnknownOption(storedResourcesSchema);

/** The blueprint `input` describes, with every default filled in; throws the `SchemaError`. */
export const parseWorkspaceBlueprint: (input: unknown) => WorkspaceBlueprint =
  Schema.decodeUnknownSync(workspaceBlueprintSchema);
