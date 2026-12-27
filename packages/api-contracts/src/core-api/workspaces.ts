import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";

import { CONTROL_SCOPE_PROBLEMS, controlScopeProblem } from "../control-scope.js";
import {
  canonicalRevocationHost,
  brokeredSecretsProblems,
  brokeredSecretValuesProblems,
  networkPolicyProblems,
  type BrokeredSecret,
  type NetworkPolicy,
} from "../network-policy.js";
import { boatFailureSchema } from "./boat-failures.js";
import { BudgetExceededError } from "./budgets.js";
import { connectedAccountProviderSchema } from "./connected-accounts.js";
import { EndpointUrl } from "./endpoint-url.js";
import { PersonId } from "./person-id.js";
import { refusalWords } from "./refusal-words.js";
import { runCommandSchema, runSchema } from "./runs.js";
import { workspaceProcessUserSchema } from "./sessions.js";

const NonEmptyString = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed());

/** A control scope a create names (`controlScopeProblem`'s rules: one segment, not `sealant…`). */
export const controlScopeSchema = Schema.String.check(
  Schema.makeFilter(controlScopeProblem, refusalWords(...Object.values(CONTROL_SCOPE_PROBLEMS))),
);

/**
 * `retained`: the workspace's executor ended (or its capture launch failed after it started)
 * with work on its disk not confirmed saved. It is kept, not dead: the control plane drains or
 * recovers it with the capture token it was launched with, and reports `stopped` or `failed`
 * again only once the retention ends (saved and removed, discarded, or lost). A caller keeps
 * what the recovery needs — the session's lease and token — while it reads `retained`. See
 * `captureDrain.retained` for why and the recovery attempts.
 */
export const workspaceStatusSchema = Schema.Literals([
  "queued",
  "running",
  "ready",
  "failed",
  "cancelled",
  "stopped",
  "retained",
]);
export type WorkspaceStatus = typeof workspaceStatusSchema.Type;

/** Request families. A deployment registers only the adapters it can actually launch. */
export const runtimeAdapterIds = [
  "docker",
  "k8s",
  "k3s",
  "cloudflare",
  "microvm",
  "boat",
  "host-vm",
  "paired-node",
] as const;

/** Policy and secret refusals name the field they are about; they never hold a secret's value. */
const policyRefusalWords = refusalWords(
  /^(networkPolicy|brokeredSecrets|brokeredSecretValues|revocation)\b.*$/,
);

const PortNumber = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }));

const networkPolicyStructSchema = Schema.Struct({
  mode: Schema.Literals(["standard", "restricted"]),
  policyHash: NonEmptyString,
  sourcePolicyId: Schema.optional(NonEmptyString),
  sourcePolicyRevision: Schema.optional(Schema.Int),
  requireVmIsolation: Schema.optional(Schema.Boolean),
  allowHosts: Schema.optional(
    Schema.Array(
      Schema.Struct({
        host: NonEmptyString,
        ports: Schema.optional(Schema.Array(PortNumber)),
        inspectTls: Schema.optional(Schema.Boolean),
        methods: Schema.optional(Schema.Array(NonEmptyString)),
        pathPrefixes: Schema.optional(Schema.Array(NonEmptyString)),
      }),
    ),
  ),
  allowMirrors: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.Literals(["npm", "docker"]),
        host: NonEmptyString,
        port: PortNumber,
      }),
    ),
  ),
  allowResources: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: NonEmptyString,
        host: NonEmptyString,
        port: PortNumber,
        guestIp: NonEmptyString,
      }),
    ),
  ),
});

/**
 * A workspace's network policy (`spec.networkPolicy`, workspace isolation architecture §8.4).
 * `standard`: public internet less private, metadata and host addresses. `restricted`: only the
 * hosts, mirrors and resources it lists. A Docker workspace with a `restricted` policy, or with
 * any brokered secret, runs behind its own egress proxy. The rules are `networkPolicyProblems`'.
 */
export const networkPolicySchema = networkPolicyStructSchema.check(
  Schema.makeFilter(
    (policy: NetworkPolicy) => [...networkPolicyProblems(policy)],
    policyRefusalWords,
  ),
);
export type NetworkPolicySpec = typeof networkPolicySchema.Type;

/**
 * Project secrets the workspace never holds (`spec.brokeredSecrets`): it reads `placeholder` from
 * `name`, and its egress proxy swaps in the real value, only inside `headerName` and only on
 * HTTPS to one of `bindHosts`. The rules are `brokeredSecretsProblems`'.
 */
export const brokeredSecretsSchema = Schema.Array(
  Schema.Struct({
    secretId: NonEmptyString,
    name: NonEmptyString,
    placeholder: NonEmptyString,
    secretRef: NonEmptyString,
    headerName: NonEmptyString,
    bindHosts: Schema.Array(NonEmptyString),
    methods: Schema.optional(Schema.Array(NonEmptyString)),
    pathPrefixes: Schema.optional(Schema.Array(NonEmptyString)),
  }),
).check(
  Schema.makeFilter(
    (secrets: readonly BrokeredSecret[]) => [...brokeredSecretsProblems(secrets)],
    policyRefusalWords,
  ),
);
export type BrokeredSecretsSpec = typeof brokeredSecretsSchema.Type;

/**
 * The values of a request's brokered secrets, keyed by each secret's `secretRef`. Sealed with the
 * credential key at rest, handed only to the workspace's egress proxy, and never part of the spec,
 * the workspace's environment or any read response.
 */
export const brokeredSecretValuesSchema = Schema.Record(Schema.String, Schema.String);

export const workspaceRuntimeSchema = Schema.Struct({
  adapter: Schema.Literals(runtimeAdapterIds),
  /**
   * The executor's identity on its runtime: the Docker container id, the Pod name, the MicroVM
   * id. This is the id a caller records at launch and names in a stop's `completion`.
   */
  resourceId: NonEmptyString,
  reference: NonEmptyString,
  /** `retained`: the executor is kept with its disk for recovery (see `workspaceStatusSchema`). */
  status: Schema.Literals(["pending", "running", "ready", "failed", "stopped", "retained"]),
  endpoint: Schema.optional(Schema.String),
  /**
   * ISO-8601 instant the runtime itself ends the executor, whatever anyone asks: a Lambda
   * MicroVM's maximum duration from its start. `null` where the runtime imposes no lifetime
   * (Docker, Kubernetes). A caller holding unsaved work on the executor drains before it. Absent
   * only from control planes that predate it.
   */
  deadline: Schema.optional(Schema.NullOr(Schema.String)),
  /** The run (launch attempt) this executor belongs to. Absent from older control planes. */
  runId: Schema.optional(NonEmptyString),
  /** The launch identity the create named for this executor (`launchId`), when it named one. */
  launchId: Schema.optional(NonEmptyString),
  /**
   * The executor's control scope (`control-scope.ts`): the subdirectory of the deployment's
   * control root it mounts at `/run/sealant`, where the caller serves its `capture.sock` and
   * `session.sock`. The create's `controlScope` when it named one, else the container name.
   * Absent on a runtime with no control directory (Kubernetes, Boat, MicroVM, Cloudflare, Docker
   * without `WORKSPACE_CONTROL_SOCKET_HOST_DIR`) and from older control planes.
   */
  controlScope: Schema.optional(NonEmptyString),
});
export type WorkspaceRuntime = typeof workspaceRuntimeSchema.Type;

export const workspaceSshTargetSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  attemptId: NonEmptyString,
  runtime: Schema.Struct({
    adapter: Schema.Literals(runtimeAdapterIds),
    resourceId: NonEmptyString,
    reference: NonEmptyString,
    status: Schema.Literals(["pending", "running", "ready", "failed", "stopped"]),
    endpoint: Schema.String,
  }),
  /**
   * Who the gateway runs this workspace's SSH sessions as, always stated: the workspace owner's
   * Linux user (a decimal uid, from the owner's `credentialsHome`), or `null` for root. A gateway
   * refuses a target that does not state it (an older API, which knows no SSH user), never reads
   * the silence as root. Sent only to a gateway that says it runs sessions as a user
   * (`x-sealant-gateway-ssh-user: 1`); a workspace with a user refuses any other gateway.
   */
  sessionUser: Schema.NullOr(NonEmptyString),
  /**
   * The key fingerprint the gateway named in `x-sealant-ssh-key-fingerprint`, echoed once the API
   * found it still registered to the principal. Absent when the gateway named none. A gateway that
   * named one refuses a target without it (an older API, which never checked the key).
   */
  sshKeyFingerprint: Schema.optional(NonEmptyString),
});
export type WorkspaceSshTarget = typeof workspaceSshTargetSchema.Type;

/**
 * Whether an image can run Mend's per-person layout on a runtime (Mend ADR 0016): the verdict of
 * the image build's probe (`metadata.imageProbe`: setuid `sudo` and a usable sudoers rule,
 * `useradd`, `setfacl`, `setpriv`, `flock`, a writable passwd, the `mend` group and the reserved
 * ids, git trusting `/workspace/repo` whoever owns it, and what its sealantd reports), the runtime's `no_new_privs` (Kubernetes), and ACLs on
 * `/workspace` as the operator declares them (`SEALANT_WORKSPACE_ACLS`). What is not known is
 * `unknown`, never `supported`.
 */
export const workspaceImagePersonLayoutSchema = Schema.Struct({
  status: Schema.Literals(["supported", "unsupported", "unknown"]),
  /**
   * Stable codes of what the image or the runtime lacks (`setuid-sudo`, `sudo-no-new-privileges`,
   * `useradd`, `setpriv`, `flock`, `reserved-ids`, `git-safe-directory`, `sealantd:<capability>`,
   * `acl`, …).
   */
  missing: Schema.Array(Schema.String),
  /**
   * What could not be read: `probe` (an image built before the probe), `sealantd`, `flock`,
   * `git-safe-directory`, `acl`.
   */
  unknown: Schema.Array(Schema.String),
  /** The runtime the answer is for: the workspace's, or the deployment's default before create. */
  runtime: NonEmptyString,
  /** ACLs on that runtime's `/workspace`, as the operator declared them. */
  acl: Schema.Literals(["supported", "unsupported", "unknown"]),
});
export type WorkspaceImagePersonLayout = typeof workspaceImagePersonLayoutSchema.Type;

/**
 * Whether a workspace's processes can be started as a person's Linux user (`user` on exec and
 * sessions): `supported` when the sealantd of the image its latest launch booted reports
 * `exec.user` (the image build's probe), `unsupported` when it does not or the runtime never runs a
 * process as a user (Cloudflare), `unknown` when nothing says (an image built before the probe).
 * The exec or session itself asks the running daemon, whose answer decides.
 */
export const workspaceProcessUserCapabilitySchema = Schema.Literals([
  "supported",
  "unsupported",
  "unknown",
]);
export type WorkspaceProcessUserCapability = typeof workspaceProcessUserCapabilitySchema.Type;

export const workspacePublishedImageSchema = Schema.Struct({
  reference: NonEmptyString,
  digestReference: NonEmptyString,
  digest: NonEmptyString,
  /** Absent from control planes before the per-person capability. */
  personLayout: Schema.optional(workspaceImagePersonLayoutSchema),
});

/** Public artifact facts. Native provenance remains readable without authorizing execution. */
export const workspacePublicationSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("oci"),
    publicationId: NonEmptyString,
    image: Schema.Struct({
      repository: NonEmptyString,
      tag: NonEmptyString,
      reference: NonEmptyString,
      digestReference: NonEmptyString,
      digest: NonEmptyString,
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("microvm"),
    publicationId: NonEmptyString,
    image: Schema.Struct({
      imageArn: NonEmptyString,
      imageVersion: NonEmptyString,
      planHash: NonEmptyString,
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("boat-native"),
    publicationId: NonEmptyString,
    snapshot: Schema.Struct({
      kind: Schema.Literal("boat-saved-snapshot"),
      owner: NonEmptyString,
      build: NonEmptyString,
      recipeHash: NonEmptyString,
      receiptHash: NonEmptyString,
      identity: Schema.Struct({
        name: NonEmptyString,
        sourceSandboxId: NonEmptyString,
        createdAt: NonEmptyString,
        snapshotId: Schema.optional(NonEmptyString),
      }),
    }),
    evidence: Schema.Struct({
      recipeHash: NonEmptyString,
      receiptHash: NonEmptyString,
      assetsHash: NonEmptyString,
      runtime: Schema.Struct({
        source: NonEmptyString,
        platform: Schema.Literal("linux/amd64"),
        manifest: NonEmptyString,
        sealantd: NonEmptyString,
        sealantctl: NonEmptyString,
      }),
      daemonRecovery: Schema.Literals(["supported", "unsupported", "unknown"]),
      executorRecovery: Schema.Literal("unverified"),
    }),
  }),
]);
export type WorkspacePublication = typeof workspacePublicationSchema.Type;

export const workspaceErrorSchema = Schema.Struct({
  message: Schema.String,
  code: Schema.optional(NonEmptyString),
  /**
   * Why Boat refused, or did not answer, the call that failed this Boat workspace's launch or image
   * build: the kind, and Boat's own code, message and request id. Absent for any other failure.
   */
  boat: Schema.optional(boatFailureSchema),
});

export const githubWorkspaceSourceSelectionSchema = Schema.Struct({
  provider: Schema.Literal("github"),
  installationId: NonEmptyString,
  installationRepositoryId: NonEmptyString,
  ref: Schema.optional(NonEmptyString),
});
export type GitHubWorkspaceSourceSelection = typeof githubWorkspaceSourceSelectionSchema.Type;

// Connected-account selection (mirrors `newWorkspaceCredentialsSchema` in @sealant/validators):
// values are connected-account ids ("cacc_…") or per-provider account names; explicit per-provider
// entries win over the profile's bindings. Resolved server-side into opaque blueprint
// `credentialRefs` — no secret material ever appears in the request or the blueprint.
export const createWorkspaceCredentialsSchema = Schema.Struct({
  profileId: Schema.optional(NonEmptyString),
  claude: Schema.optional(NonEmptyString),
  codex: Schema.optional(NonEmptyString),
  github: Schema.optional(NonEmptyString),
  antigravity: Schema.optional(NonEmptyString),
  pi: Schema.optional(NonEmptyString),
  opencode: Schema.optional(NonEmptyString),
});
export type CreateWorkspaceCredentials = typeof createWorkspaceCredentialsSchema.Type;

/**
 * `spec.runtime.resources` of a create: this workspace will never be linked to project resources
 * (`PUT /v1/resource-domains/:id/workspace-links/:workspaceId`). Absent, a workspace may be linked,
 * as before the option existed, on every runtime.
 *
 * What it buys is runtime-specific. On Boat a workspace's way to reach resources is built when it
 * launches (a gateway on sealant's Docker host, a tunnel and a resolver in the VM); with `"none"`
 * none of it is built, the workspace is ready sooner, and a Boat deployment with no resource
 * gateway can run it. A later link of such a workspace is refused there
 * (`ResourceWorkspaceWithoutResourcesError`, 409). A Boat deployment with no resource gateway
 * refuses a Boat workspace created without the option before it is built: the launch fails with
 * `WORKSPACE_GATEWAY_UNAVAILABLE_CODE` as the workspace's `error.code`. Docker and Kubernetes
 * attach resources to a running workspace, so they do not enforce the option: a later link works.
 */
export const WORKSPACE_RESOURCES_NONE = "none";

/**
 * `error.code` of a workspace whose launch a Boat deployment with no resource gateway refused: the
 * workspace may be linked to resources (it was created without `runtime.resources: "none"`), and
 * this deployment has nothing to reach them through. Nothing was built and no VM was created.
 */
export const WORKSPACE_GATEWAY_UNAVAILABLE_CODE = "gateway-unavailable";

export const createWorkspaceRequestSchema = Schema.Struct({
  /** Existing resource domain for image reuse only. Omitted selects the authenticated owner. */
  imageScopeId: Schema.optional(NonEmptyString),
  ownerUserId: PersonId,
  registryId: NonEmptyString,
  repository: NonEmptyString,
  tag: NonEmptyString,
  name: Schema.optional(NonEmptyString),
  sourceSelection: Schema.optional(githubWorkspaceSourceSelectionSchema),
  dotfilesSelection: Schema.optional(githubWorkspaceSourceSelectionSchema),
  credentials: Schema.optional(createWorkspaceCredentialsSchema),
  /**
   * The workspace's spec (the blueprint in `@sealant/validators`), stored with the workspace and
   * read again by every restart. `runtime.resources: "none"` in it is the caller's statement that
   * this workspace will never be linked to project resources (see
   * `WORKSPACE_RESOURCES_NONE`).
   */
  spec: Schema.Unknown,
  // The transient secret channel: validated by `parseWorkspaceSecretEnv`, encrypted at rest on
  // the build job until launch, delivered to the workspace daemon as a boot file, and NEVER part
  // of the blueprint/spec, the attempt snapshot, or any read response. See the SDK README.
  secretEnv: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  // The capture source's session credential (sealantd ADR-0015): required with a `capture`
  // workspace source and refused with any other. Sealed and delivered exactly like `secretEnv`,
  // reaching the daemon's boot secret file as `SEALANT_CAPTURE_TOKEN`; never the spec, the attempt
  // snapshot, or any read response. Not retained: a capture workspace cannot be restarted in place.
  captureToken: Schema.optional(NonEmptyString),
  /**
   * The values of the spec's `brokeredSecrets`, keyed by `secretRef`: required for each one, and
   * refused without them. Sealed like `secretEnv`, but never delivered to the workspace: only its
   * egress proxy receives them. Kept sealed for the workspace's life, so a restart and a restarted
   * proxy get them again.
   */
  brokeredSecretValues: Schema.optional(brokeredSecretValuesSchema),
  // Per-create TTL override in seconds; when omitted the server default TTL (if configured)
  // applies. The reaper stops the workspace once the TTL elapses.
  ttlSeconds: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  /**
   * Makes the create idempotent for this owner: a repeated create with the same key returns the
   * workspace the first one made (`replayed: true`) instead of creating another, so a caller that
   * lost the answer (a crash, a timeout) can repeat it or look the workspace up
   * (`GET /v1/workspaces?idempotencyKey=`). Scoped to `ownerUserId`. The `idempotency-key` header
   * means the same; this field wins when both are sent.
   */
  idempotencyKey: Schema.optional(NonEmptyString),
  /**
   * The caller's immutable identity for the ONE physical executor this create launches, minted
   * before create (a caller that makes the create idempotent can reuse its idempotency key). It is
   * recorded on the launch attempt and reported with the executor (`runtime.launchId`); a stop's
   * completion attestation that names a launch must name this one.
   */
  launchId: Schema.optional(NonEmptyString),
  /**
   * The control scope of the ONE executor this create launches: the subdirectory of the
   * deployment's control root it mounts at `/run/sealant` (`control-scope.ts`). A caller that
   * serves the executor's `capture.sock` and `session.sock` names it so it can bind both there
   * BEFORE the create, and so before sealantd dials them. One path segment of lowercase letters,
   * digits, `_`, `.` and `-`, never starting with `sealant` (sealant's own directories there do).
   * Recorded on the launch attempt and unique for all time: a create naming a scope any executor
   * has held is refused (`409`, code `control-scope-taken`), first come, first served, so mint it
   * unguessable (from the launch id). Kept by the executor's recovery; a restart is a new
   * executor, in its container name's scope. Refused on a runtime with no control directory.
   * Omitted: the executor's container name, reported as `runtime.controlScope`.
   */
  controlScope: Schema.optional(controlScopeSchema),
  /**
   * The SSH gateway runs this workspace's SSH sessions as its owner's own Linux user: the person
   * the owner is bound to (`POST /v1/users/:id/person`). The create must carry a capture owner map
   * giving that person their bound uid, and `runtime.credentialsHome` must be their bound uid and
   * home; otherwise 403 (`WorkspaceSshOwnerRefusedError`). The caller names no user. The user need not exist
   * yet: until it does, an SSH session is refused, never run as root. Absent or false: root. A
   * control plane reports it takes this with `features.workspaceSshUser`; an older one ignores it.
   */
  sshAsOwner: Schema.optional(Schema.Boolean),
  /**
   * Paired personal compute node id (`mend node`, ADR 0030) to run this workspace on. Strictly
   * owner-scoped: the node must exist, be unrevoked, and belong to `ownerUserId`.
   */
  nodeId: Schema.optional(NonEmptyString),
  /**
   * Optional top-level runtime selector (ADR 0030). When paired with `nodeId`, `"docker"` or
   * `"host-vm"` selects the local runtime on that paired node (`paired-node` +
   * `spec.runtime.nodeRuntime`); without `nodeId`, sets `spec.target.runtime.family` unless it
   * conflicts with a nested selector.
   */
  runtime: Schema.optional(Schema.Literals(["auto", ...runtimeAdapterIds])),
});
export type CreateWorkspaceRequest = typeof createWorkspaceRequestSchema.Type;

export const createWorkspaceHeadersSchema = Schema.Struct({
  "idempotency-key": Schema.optional(NonEmptyString),
});
export type CreateWorkspaceHeaders = typeof createWorkspaceHeadersSchema.Type;

/**
 * The `harnessId` stamped on runs created by the deterministic-exec endpoint, so consumers can tell
 * check runs apart from harness runs when listing/reading runs.
 */
export const execRunHarnessId = "exec";

/**
 * Deterministic exec: run an ORDERED LIST of commands in the workspace, recorded as ONE run (a
 * "check run") — e.g. a causal proof `base fails · head passes · revert fails` as three commands
 * with three recorded exit codes.
 *
 * Semantics differ deliberately from harness runs: every command executes IN ORDER regardless of
 * exit codes (a nonzero exit is a check DATUM, not an execution failure), and the run completes iff
 * every command executed and was recorded. The run's `exitCode` is the LAST command's; per-command
 * exit codes live in the execution record (`processExited` events). The run FAILS only when the
 * execution machinery broke (workspace gone, transport dropped mid-command) — so `status` answers
 * "can I trust these exit codes", not "did the checks pass".
 */
export const execWorkspaceRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
  /** Commands execute sequentially in the workspace, each recorded like any other process. */
  commands: Schema.Array(runCommandSchema).check(Schema.isNonEmpty(), Schema.isMaxLength(32)),
  /**
   * Refused here (`409`, `user-unsupported`), never ignored: an exec as a Linux user is asked for
   * with `POST /v1/workspaces/:id/exec-as-user` (`execWorkspaceAsUserRequestSchema`), a route a
   * control plane that cannot run one answers `404`, so a mixed-version fleet never runs it as root.
   */
  user: Schema.optional(workspaceProcessUserSchema),
});
export type ExecWorkspaceRequest = typeof execWorkspaceRequestSchema.Type;

/**
 * `POST /v1/workspaces/:id/exec-as-user`: an exec whose every command runs as `user` (see
 * `workspaceProcessUserSchema`), checked against the running executor before the run is made and
 * recorded on the run (`user`); otherwise as `POST /v1/workspaces/:id/exec`. Its own route, so a
 * control plane from before it answers `404` instead of running the commands as the workspace's
 * own user.
 */
export const execWorkspaceAsUserRequestSchema = Schema.Struct({
  ...execWorkspaceRequestSchema.fields,
  user: workspaceProcessUserSchema,
});
export type ExecWorkspaceAsUserRequest = typeof execWorkspaceAsUserRequestSchema.Type;

/**
 * How much of each stream of each command `POST /v1/workspaces/:id/exec-sync` answers with: the
 * first 64 KiB of its stdout and of its stderr. The run's record has all of it.
 */
export const EXEC_SYNC_OUTPUT_LIMIT_BYTES = 64 * 1024;

/** One command of a synchronous exec: its exit and what it printed. */
export const execCommandResultSchema = Schema.Struct({
  /** Its exit code; `null` when its exit was not seen (the run's `errorMessage` says why). */
  exitCode: Schema.NullOr(Schema.Number),
  /** The first `EXEC_SYNC_OUTPUT_LIMIT_BYTES` of its stdout, decoded as UTF-8. */
  stdout: Schema.String,
  /** The first `EXEC_SYNC_OUTPUT_LIMIT_BYTES` of its stderr, decoded as UTF-8. */
  stderr: Schema.String,
  /**
   * Some of its output is not here: past the limit, or held back by the workspace. Read the run's
   * record (`GET /v1/runs/:runId/timeline`) for the rest.
   */
  truncated: Schema.Boolean,
});
export type ExecCommandResult = typeof execCommandResultSchema.Type;

/**
 * `POST /v1/workspaces/:id/exec-sync` (and `/exec-sync-as-user`): `POST /v1/workspaces/:id/exec`
 * answered when the run has settled, in the same request, never queued. The run is recorded as
 * every exec run is, and settles the same way: completed with the last command's exit code (a
 * nonzero exit is data), or failed, saying why. `results` holds each command that started, in
 * order: one that was never sent (after a failure, or past the request's budget) has none.
 *
 * For short commands (`git status`, a probe). A request held open past the budget, or abandoned by
 * its client, fails the run: no further command is sent, and one already started may still run.
 */
export const execWorkspaceSyncResponseSchema = Schema.Struct({
  run: runSchema,
  results: Schema.Array(execCommandResultSchema),
});
export type ExecWorkspaceSyncResponse = typeof execWorkspaceSyncResponseSchema.Type;

/** The `harnessId` stamped on runs that apply a person's dotfiles (`applyWorkspaceDotfiles`). */
export const dotfilesRunHarnessId = "dotfiles";

/** How a dotfiles tree is applied: chezmoi and stow layouts are detected by `auto`. */
export const workspaceDotfilesManagerSchema = Schema.Literals(["auto", "chezmoi", "stow", "copy"]);

/**
 * A dotfiles repository cloned as the person (no credential reaches the workspace: a repository
 * only the person's own identity can reach is resolved by the caller and sent as an archive).
 */
export const applyWorkspaceDotfilesRepositorySchema = Schema.Struct({
  /** An `https://` clone URL with no credential in it (no `user:token@`). */
  url: NonEmptyString.check(Schema.isPattern(/^https:\/\/[^\s'"\\]+$/)),
  /** Branch or tag; omitted clones the remote's default branch. */
  ref: Schema.optional(NonEmptyString),
  manager: Schema.optional(workspaceDotfilesManagerSchema),
  /** Run the bootstrap command after applying (when the checkout has it). Default true. */
  bootstrap: Schema.optional(Schema.Boolean),
  /** Relative to the checkout; default `./install.sh`. */
  bootstrapCommand: Schema.optional(NonEmptyString),
});

/** A caller-resolved dotfiles tree, as at create (`spec.runtime.dotfilesArchives`). */
export const applyWorkspaceDotfilesArchiveSchema = Schema.Struct({
  /** base64 of a `.tar.gz`; at most 6 MiB of base64 (about 4 MiB decoded). */
  data: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(6 * 1024 * 1024),
    Schema.isPattern(/^[A-Za-z0-9+/]+={0,2}$/),
  ),
  manager: Schema.optional(workspaceDotfilesManagerSchema),
  /** Where the tree lands: `home` (default) or `config` (`~/.config`, copy manager only). */
  target: Schema.optional(Schema.Literals(["home", "config"])),
  /** Run `./install.sh` (or `bootstrapCommand`) after applying when present. Default true. */
  bootstrap: Schema.optional(Schema.Boolean),
  bootstrapCommand: Schema.optional(NonEmptyString),
});

/**
 * Apply a person's dotfiles into their home of a RUNNING workspace, as their Linux user
 * (docs/connected-accounts-design.md §6g; Mend's ADR 0016 decision 11): the same sources as a
 * create's dotfiles (a repository, archives, or both; the repository first, archives after in
 * order) and the same applier (sealantd's: chezmoi, stow or copy, then each tree's bootstrap).
 *
 * `user` must exist and must not be root or in root's group, and `home` must be its passwd home: an
 * existing directory of the user's, reached without a symbolic link. The clone, chezmoi, stow, the
 * `copy` manager and the bootstrap run as the user, and every file in the home is written as the
 * user: sealantd unpacks archives outside every home, and a link the person planted is followed only
 * as them (see docs/connected-accounts-design.md §6g). `onBehalfOfUserId` names whose dotfiles they are: it is
 * recorded on the run, and a home whose logins another person holds is refused (`home-held`). Answered `202` with a run (`harnessId`
 * `dotfiles`) once the archives are staged: the run's first `processStarted` is the bootstrap,
 * started once every file is applied; its output and exit are the run's. The run completes with the
 * bootstrap's exit code (0 when no tree had one) and fails, with the daemon's words, when the apply
 * was refused or the bootstrap ran past 30 minutes (it is stopped).
 */
export const applyWorkspaceDotfilesRequestSchema = Schema.Struct({
  /** The workspace's owner (owner scope; uniform 404 otherwise). */
  ownerUserId: PersonId,
  /** The Sealant user whose dotfiles these are: recorded on the run (`metadata.dotfiles`). */
  onBehalfOfUserId: PersonId,
  /** The Linux user to apply as (a login name or a uid); never root. */
  user: workspaceProcessUserSchema,
  /** The user's passwd home: absolute, normalised, never under `/workspace`. */
  home: NonEmptyString,
  repository: Schema.optional(applyWorkspaceDotfilesRepositorySchema),
  archives: Schema.optional(
    Schema.Array(applyWorkspaceDotfilesArchiveSchema).check(Schema.isMaxLength(4)),
  ),
});
export type ApplyWorkspaceDotfilesRequest = typeof applyWorkspaceDotfilesRequestSchema.Type;

/**
 * Stable `code`s of the `WorkspaceConflictError` a dotfiles apply answers, nothing applied:
 * `workspace-not-running` (no ready executor), `dotfiles-user-unsupported` (the workspace's
 * sealantd cannot apply dotfiles as a user), `user-unknown` (no such user: make it first),
 * `user-root` (the user is root or in root's group), `home-mismatch` (the home is not the user's
 * passwd home), `home-unusable` (the home is missing, not a directory, not the user's, or reached
 * through a symbolic link), `home-held` (another person's logins are held in the home).
 */
export const workspaceDotfilesConflictCodes = [
  "workspace-not-running",
  "dotfiles-user-unsupported",
  "user-unknown",
  "user-root",
  "home-mismatch",
  "home-unusable",
  "home-held",
] as const;
export type WorkspaceDotfilesConflictCode = (typeof workspaceDotfilesConflictCodes)[number];

/**
 * Bind a standby workspace's working directory, or a bindable extra mount, to one subdirectory of
 * its root (sealantd ADR-0014). `mountPath` defaults to the working directory; an empty `subpath`
 * unbinds. The reply is the workspace's full set of live bindings, which every relaunch re-applies.
 */
export const bindWorkspaceRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
  mountPath: Schema.optional(NonEmptyString),
  subpath: Schema.String,
});
export type BindWorkspaceRequest = typeof bindWorkspaceRequestSchema.Type;

export const workspaceBindSchema = Schema.Struct({
  mountPath: NonEmptyString,
  subpath: NonEmptyString,
});
export const workspaceBindsSchema = Schema.Struct({
  binds: Schema.Array(workspaceBindSchema),
});
export type WorkspaceBinds = typeof workspaceBindsSchema.Type;

/** Which flush sealantd runs: `final` (the executor is ending) or `suspend` (a checkpoint). */
export const workspaceCaptureFlushKindSchema = Schema.Literals(["final", "suspend"]);
export type WorkspaceCaptureFlushKind = typeof workspaceCaptureFlushKindSchema.Type;

/**
 * Flush a capture-sourced workspace's captures (sealantd ADR-0015 `capture.flush`): a capture,
 * then everything staged is shipped and registered on the session channel. Synchronous over the
 * daemon's control connection, bounded by `deadlineMs`. The reply is the daemon's capture status.
 *
 * `kind: "final"` says the executor is ending: the daemon stops its managed processes (SIGTERM,
 * then SIGKILL after `graceMs`), snapshots both capture classes, ships, and reports `complete`.
 * Only `complete === true` means the executor's work is saved. After a final flush the daemon
 * refuses new work for good. A final flush that runs past its deadline answers `complete: false`
 * and keeps shipping in the daemon, so later status reads and repeated finals converge.
 * `kind: "suspend"` (the default) is a checkpoint: the executor keeps running.
 */
export const flushWorkspaceCaptureRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
  /** `final` or `suspend` (the default). */
  kind: Schema.optional(workspaceCaptureFlushKindSchema),
  /** How long the daemon may take before it answers, in milliseconds. Absent: its own default. */
  deadlineMs: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  /**
   * Final only: how long managed processes get between SIGTERM and SIGKILL, in milliseconds,
   * counted inside `deadlineMs`. Absent: the daemon's default.
   */
  graceMs: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type FlushWorkspaceCaptureRequest = typeof flushWorkspaceCaptureRequestSchema.Type;

/**
 * Read a capture-sourced workspace's capture status (sealantd `capture.status`) without flushing:
 * what a drain polls to show `saving · N left` and to know when the executor may go away.
 */
export const getWorkspaceCaptureStatusQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
});
export type GetWorkspaceCaptureStatusQuery = typeof getWorkspaceCaptureStatusQuerySchema.Type;

export const captureClassSchema = Schema.Literals(["small", "bulk"]);
export type CaptureClass = typeof captureClassSchema.Type;

/** One capture class's snaps (sealantd `CaptureClassSnaps`). */
export const captureClassSnapsSchema = Schema.Struct({
  class: captureClassSchema,
  /** Snaps of this class that failed since the daemon started. */
  snapsFailed: Schema.Number,
  /** The last snap's error, while the last snap failed; absent once one succeeds. */
  lastSnapError: Schema.optional(Schema.String),
  /** When the current run of failed snaps began (Unix ms), while the last snap failed. */
  snapFailingSinceUnixMs: Schema.optional(Schema.Number),
});
export type CaptureClassSnaps = typeof captureClassSnapsSchema.Type;

/**
 * Where in an executor's own history it made an answer or a seal (sealantd's stamp, decision 17):
 * its capture lease epoch, the launch it runs as, the daemon boot that answered, how many daemon
 * boots opened its disk (0: unknown), an observation number that only grows within that boot, and
 * the capture head. Evidence about one executor is ordered by it, never by any clock: of the same
 * epoch, launch and boot by `observation`; of the same epoch and launch and different boots whose
 * generations are both above 0 and differ, by (`bootGeneration`, `observation`); anything else
 * cannot be ordered.
 */
export const captureExecutorOriginSchema = Schema.Struct({
  epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  launch: NonEmptyString,
  bootId: NonEmptyString,
  bootGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  observation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  headN: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type CaptureExecutorOrigin = typeof captureExecutorOriginSchema.Type;

/**
 * A capture step running past its bound (sealantd `CaptureOverdue`): what is running, outermost
 * first and `›`-separated (`small snap › git cat-file --batch-check`), when it started (Unix ms,
 * display only), how long it had been running when the answer was made, and its bound (ms).
 */
export const captureOverdueSchema = Schema.Struct({
  step: NonEmptyString,
  startedUnixMs: Schema.Number,
  runningMs: Schema.Number,
  boundMs: Schema.Number,
});
export type CaptureOverdue = typeof captureOverdueSchema.Type;

/** One capture root's status: every field of `workspaceCaptureStatusSchema` but `roots`. */
const captureRootStatusSchema = Schema.Struct({
  epoch: Schema.Number,
  worktreeId: NonEmptyString,
  /** The newest capture the session channel has registered for this worktree. */
  headN: Schema.optional(Schema.Number),
  /** Captures staged on the executor and not yet registered: the unsaved queue. */
  pending: Schema.Number,
  stagedBytes: Schema.Number,
  uploadedObjects: Schema.Number,
  uploadedBytes: Schema.Number,
  registered: Schema.Number,
  fenced: Schema.Boolean,
  paused: Schema.Boolean,
  lastSnapUnixMs: Schema.optional(Schema.Number),
  /**
   * Capture classes the registrar refused for the session's byte quota: nothing of these ships
   * until the next epoch or re-plan, whatever `pending` says. Non-empty means work is NOT being
   * saved. Absent from control planes that predate it.
   */
  refused: Schema.optional(Schema.Array(captureClassSchema)),
  /**
   * Bytes still to ship, and bulk captures still pending (sealantd's `pending_bytes` /
   * `pending_bulk`). Every field below `refused` is absent until the daemon reports it (the
   * control plane's pinned sealantd wire predates them).
   */
  pendingBytes: Schema.optional(Schema.Number),
  pendingBulk: Schema.optional(Schema.Number),
  /**
   * The daemon's own account of its last FINAL flush: true only when it quiesced every managed
   * process, snapshotted both capture classes and registered everything. The only proof that an
   * executor may go away; `pending === 0` alone is not. Absent until sealantd reports it (read
   * absent as not complete).
   */
  complete: Schema.optional(Schema.Boolean),
  /**
   * Why the last final flush is not complete (`not-final`, `in-progress`, `processes-remain`,
   * `sweep-unavailable`, `snapshot-failed`, `unreadable`, `fenced`, `conflict`, `deadline`,
   * `ship-failed`, `pending`, `internal`). A class whose last snap failed is `snapshot-failed`. A
   * repository's root (`roots`) can also say `unavailable` (no engine runs on it, and its disk may
   * hold work) or `not_a_repository` (the path holds something else, which fails no flush).
   */
  incompleteReason: Schema.optional(Schema.String),
  /**
   * Paths the last snap of each class could not read (listed, stat'ed or opened), summed over
   * both classes. Never taken as deleted: an automatic snap carries a path's last captured
   * content forward, a final snap fails instead.
   */
  unreadable: Schema.optional(Schema.Number),
  /** Of `unreadable`, the paths whose last captured content was carried forward. */
  carried: Schema.optional(Schema.Number),
  /**
   * The first unreadable paths (at most 20), virtual: `tree/<path>` under the worktree,
   * `.git/<path>`, `harness/<path>`; small class first.
   */
  unreadablePaths: Schema.optional(Schema.Array(Schema.String)),
  /**
   * A capture the registrar refused to register that the executor is working through:
   * `missing-objects` (an object it names is not in the store) or `unrestorable` (a section's
   * tree would not restore). Nothing is dropped: its objects are uploaded again and it is
   * rebuilt from disk in its place.
   */
  registerRefused: Schema.optional(Schema.String),
  /** That refused capture's chain position. */
  registerRefusedN: Schema.optional(Schema.Number),
  /** The first keys (at most 20) the registrar named as missing. */
  registerMissing: Schema.optional(Schema.Array(Schema.String)),
  /** Register refusals the daemon has seen since it started. */
  registerRefusals: Schema.optional(Schema.Number),
  /** The refused capture waits to be rebuilt from disk; nothing behind it registers first. */
  repairing: Schema.optional(Schema.Boolean),
  /**
   * A bulk build is in progress: its capture is not queued yet, so `pending` and `pendingBulk`
   * do not count it (`pendingBytes` counts what it has staged). A drain is not done while true.
   */
  bulkBuilding: Schema.optional(Schema.Boolean),
  /**
   * Each captured class's snaps: how many failed since the daemon started, and the last one's
   * error while it fails. A snap that fails stages nothing: what changed since the last capture
   * is on the executor's disk only.
   */
  snaps: Schema.optional(Schema.Array(captureClassSnapsSchema)),
  /**
   * Derived from `snaps`: the error of the class that has been failing longest. Present means the
   * executor's newest work is NOT being captured, whatever `pending` says.
   */
  lastSnapError: Schema.optional(Schema.String),
  /** Derived from `snaps`: when the earliest current run of failed snaps began (Unix ms). */
  snapFailingSinceUnixMs: Schema.optional(Schema.Number),
  /** Derived from `snaps`: failed snaps of every class since the daemon started. */
  snapsFailed: Schema.optional(Schema.Number),
  /**
   * Where in the executor's own history this answer was made. Absent from a daemon that predates
   * the stamp: such answers cannot be ordered by position.
   */
  origin: Schema.optional(captureExecutorOriginSchema),
  /**
   * A capture step past its bound, while one is: the executor's capture is stuck there now. Not a
   * verdict: the step's own limit ends it and the snap fails (`snaps`). Absent while nothing is
   * past its bound, and from a daemon or control plane that predates it.
   */
  overdue: Schema.optional(captureOverdueSchema),
  /**
   * The executor booted under an owner map (`SEALANT_CAPTURE_OWNER_MAP`): its restores give each
   * mapped person's saved directory to them and the worktree to the group. Absent from a control
   * plane that predates it; false from a daemon that predates it.
   */
  ownerMap: Schema.optional(Schema.Boolean),
});

/** One capture root of a session that holds repositories (sealantd ADR-0016). */
export const captureRootSchema = Schema.Struct({
  /** The repository's name; empty for the main root. */
  name: Schema.String,
  /** The root, absolute. */
  path: NonEmptyString,
  /** The root's own status, `fenced` and `paused` included. */
  status: captureRootStatusSchema,
});
export type CaptureRoot = typeof captureRootSchema.Type;

export const workspaceCaptureStatusSchema = Schema.Struct({
  ...captureRootStatusSchema.fields,
  /**
   * Every root the executor captures, the main one first, when the session holds repositories.
   * `pending`, `pendingBulk`, `pendingBytes` and `stagedBytes` above are then sums over them,
   * `refused`, `bulkBuilding` and `repairing` hold for any of them, and `complete` needs every one.
   * Everything else above is the main root's: a repository whose lease is lost stops no other root
   * and pauses no harness, and only its own entry says `fenced`. Absent with a main root alone, and
   * from a daemon or control plane that predates it.
   */
  roots: Schema.optional(Schema.Array(captureRootSchema)),
});
export type WorkspaceCaptureStatus = typeof workspaceCaptureStatusSchema.Type;

/**
 * Re-plan a capture-sourced workspace (sealantd 0.15 `capture.replan`, the claim hook): the daemon
 * asks the session channel for its plan again with no worktree named, delta-materialises the
 * answer over what is on disk, and captures under the answered worktree and epoch from then on.
 * Synchronous over the daemon's control connection. Idempotent: `unchanged` is true when the
 * answer named the worktree and epoch already in force.
 */
export const replanWorkspaceCaptureRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
  /**
   * The owner map the claim needs (a capture source's `ownerMap`), or `null` for none. The daemon
   * reads its map only at boot, so a re-plan restores under the map the executor was launched
   * with: when this is given and differs from that map (including a standby launched with none),
   * the re-plan is refused with `409` code `owner-map-mismatch` before the daemon is reached.
   * Omitted, nothing is compared.
   */
  expectedOwnerMap: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        gid: Schema.Number,
        worktreeUid: Schema.Number,
        people: Schema.Array(Schema.Struct({ id: Schema.String, uid: Schema.Number })),
      }),
    ),
  ),
});
export type ReplanWorkspaceCaptureRequest = typeof replanWorkspaceCaptureRequestSchema.Type;

/**
 * What a re-plan did with one of the session's repositories (sealantd ADR-0016). `unknown`: a newer
 * daemon said something this control plane cannot name.
 */
export const captureRepositoryOutcomeSchema = Schema.Literals([
  "unchanged",
  "materialised",
  "adopted",
  "resumed",
  "stopped",
  "failed",
  "unknown",
]);
export type CaptureRepositoryOutcome = typeof captureRepositoryOutcomeSchema.Type;

/** One repository's part of a re-plan. */
export const captureRepositoryReplannedSchema = Schema.Struct({
  name: Schema.String,
  /** The root, absolute. */
  path: Schema.String,
  worktreeId: Schema.String,
  /** The lease epoch the plan names for it. */
  epoch: Schema.Number,
  /**
   * `unchanged`: captured already, as the plan says. `materialised`: its head was restored.
   * `adopted`: the repository found at its path was kept and a checkpoint of it staged. `resumed`:
   * its own staging on this disk continues its chain. `stopped`: the plan no longer names it, and
   * its directory was left. `failed`: see `errorCode`.
   */
  outcome: captureRepositoryOutcomeSchema,
  /** The capture it stands on: the head restored, or the checkpoint an adopt staged. */
  headN: Schema.optional(Schema.Number),
  headCaptureId: Schema.optional(NonEmptyString),
  /**
   * Why it `failed`: `not_a_repository` (the path holds something else), `invalid_repository` (the
   * plan names a path the daemon does not capture), `store_unfit`, `restore_failed` or
   * `snapshot_failed` (an adopted repository is captured, but its checkpoint could not be taken yet).
   */
  errorCode: Schema.optional(Schema.String),
  /** The error in words. */
  error: Schema.optional(Schema.String),
});
export type CaptureRepositoryReplanned = typeof captureRepositoryReplannedSchema.Type;

export const workspaceCaptureReplannedSchema = Schema.Struct({
  worktreeId: NonEmptyString,
  epoch: Schema.Number,
  headN: Schema.optional(Schema.Number),
  headCaptureId: Schema.optional(NonEmptyString),
  filesWritten: Schema.Number,
  bytesWritten: Schema.Number,
  filesSkipped: Schema.Number,
  bytesSkipped: Schema.Number,
  removed: Schema.Number,
  unchanged: Schema.Boolean,
  /**
   * The claimed executor's control scope (`runtime.controlScope`), when its runtime has one: the
   * subdirectory a caller claiming a standby serves its `capture.sock` and `session.sock` in.
   */
  controlScope: Schema.optional(NonEmptyString),
  /**
   * What the re-plan did with each repository the plan names, and each it no longer does. The
   * fields above are the main root's. One that failed fails neither the re-plan nor another root, so
   * read each `outcome`. Absent when there is none, and from a daemon or control plane that predates
   * it.
   */
  repositories: Schema.optional(Schema.Array(captureRepositoryReplannedSchema)),
});
export type WorkspaceCaptureReplanned = typeof workspaceCaptureReplannedSchema.Type;

export const renameWorkspaceRequestSchema = Schema.Struct({
  name: NonEmptyString,
  /** The workspace's owner. Required by the control plane: a rename that names none finds nothing. */
  ownerUserId: Schema.optional(PersonId),
});
export type RenameWorkspaceRequest = typeof renameWorkspaceRequestSchema.Type;

/**
 * `DELETE /v1/workspaces/:id/ssh-user`: the gateway runs the workspace's SSH sessions as root from
 * the next session channel on. The only change after create: no caller ever names a user.
 */
export const clearWorkspaceSshUserQuerySchema = Schema.Struct({
  /** The workspace's owner. Required by the control plane: a request that names none finds nothing. */
  ownerUserId: Schema.optional(PersonId),
});
export type ClearWorkspaceSshUserQuery = typeof clearWorkspaceSshUserQuerySchema.Type;

// Lifecycle actions are owner-scoped like execWorkspace: ownerUserId rides in the payload and a
// mismatch yields a uniform 404 (existence is not leaked).
export const stopWorkspaceRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
  /**
   * End the workspace WITHOUT saving its unsaved captures. A capture-sourced workspace is
   * otherwise drained before it stops, and kept running for as long as its work cannot be
   * confirmed saved; this is the owner's explicit way out. The request is recorded (who, when)
   * and every stop path honours it: the runtime is terminated at once, and the workspace's
   * `captureDrain` reads `discarded`. Accepted on a workspace already stopped whose runtime is
   * still up (a kept one). Owner only.
   */
  discardUnsaved: Schema.optional(Schema.Boolean),
  /**
   * The caller's attestation that its capture store holds a SEALED final capture of this
   * workspace's current executor: a FINAL flush that completed (every writer stopped, both
   * classes snapshotted, everything registered) and was recorded durably by the store. It is
   * permission to remove that executor's disk once it has ended, even when this control plane
   * never read `complete: true` from it itself (the FINAL reply was lost, the daemon exited
   * before a drain reached it). Accepted only when `executorId` names the current executor — the
   * run id, or the runtime's `resourceId` / `reference` (`workspace.details().runtime`) — and
   * nothing the control plane observed from the executor contradicts it: an older `epoch` than
   * the executor reported, a capture past `captureN`, or — in the same epoch — a report that its
   * work is NOT saved (incomplete, changed, unreadable, a failed snapshot) that the executor's
   * own history does not place before the seal (`origin`; without it, any such report at or past
   * `captureN` counts against the seal). Otherwise ignored, and the executor is kept as before.
   * Weighed again
   * when it is used: a later report that the work is not saved revokes it. A seal stands in for
   * a lost FINAL answer, never for a received one that said the work is not saved. Never a
   * reason to skip the drain of a running executor.
   * In a session that holds
   * repositories, attest only once your store holds a sealed final capture of EVERY root: each
   * repository seals its own chain, and this names the main worktree's alone. While the control
   * plane's last observation says a repository is not saved, the attestation is ignored.
   */
  completion: Schema.optional(
    Schema.Struct({
      /** The sealed capture's chain position (`n`). */
      captureN: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      /** The capture lease epoch the seal was made under. */
      epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      /** The executor the seal names: run id, or runtime `resourceId` / `reference`. */
      executorId: NonEmptyString,
      /**
       * The launch identity the seal names (`final_seal.executor`). Required when the create named
       * a `launchId`, and then it must be that one; an attestation without it, or naming another
       * launch, is ignored (a seal never transfers between executors).
       */
      launchId: Schema.optional(NonEmptyString),
      /**
       * When the store recorded the seal (ISO 8601). Kept for display: clocks order nothing. It
       * must still read as a time.
       */
      sealedAt: Schema.optional(NonEmptyString),
      /**
       * Where in the executor's own history the seal was made (sealantd stamps it on the
       * `final_seal`): the one thing that orders the seal against a report of the same capture
       * that its work is not saved. Without it, such a report at or past `captureN` counts
       * against the seal.
       */
      origin: Schema.optional(captureExecutorOriginSchema),
    }),
  ),
});
export type StopWorkspaceRequest = typeof stopWorkspaceRequestSchema.Type;

export const stopWorkspaceResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  status: workspaceStatusSchema,
  /**
   * What became of a `completion` attestation on the request: `accepted` (recorded; it lets the
   * executor's disk go once it has ended) or `ignored` (it does not name this executor, or is for
   * an older epoch; `detail` says which). Absent when the request carried none.
   */
  completion: Schema.optional(
    Schema.Struct({
      outcome: Schema.Literals(["accepted", "ignored"]),
      detail: Schema.optional(Schema.String),
    }),
  ),
});
export type StopWorkspaceResponse = typeof stopWorkspaceResponseSchema.Type;

/** Owner-scoped: ask the control plane to recover the workspace's retained executor now. */
export const recoverWorkspaceRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
});
export type RecoverWorkspaceRequest = typeof recoverWorkspaceRequestSchema.Type;

/**
 * `requested`: the workspace's executor is retained (its disk holds work not confirmed saved) and
 * a recovery attempt is due now; `recoverable` says whether its runtime can restart it on its own
 * disk (Docker) or only report it (Kubernetes, MicroVM). `not-retained`: nothing is retained for
 * the workspace's current run; nothing was done.
 */
export const recoverWorkspaceResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  state: Schema.Literals(["requested", "not-retained"]),
  recoverable: Schema.optional(Schema.Boolean),
  /**
   * The retained executor's control scope (`runtime.controlScope`), when its runtime has one: a
   * recovery boot dials only `capture.sock` there, so the caller binds that (and no
   * `session.sock`) before the recovery runs.
   */
  controlScope: Schema.optional(NonEmptyString),
});
export type RecoverWorkspaceResponse = typeof recoverWorkspaceResponseSchema.Type;

export const restartWorkspaceRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
});
export type RestartWorkspaceRequest = typeof restartWorkspaceRequestSchema.Type;

export const restartWorkspaceResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  /** The new attempt driving the fresh launch. */
  runId: NonEmptyString,
  status: workspaceStatusSchema,
});
export type RestartWorkspaceResponse = typeof restartWorkspaceResponseSchema.Type;

/**
 * What a create would build, read before the create (Mend ADR 0016 needs the per-person capability
 * before it chooses a layout): the spec is planned exactly as the build plans it, and the latest
 * image published for that plan answers. Nothing is created, built or reserved.
 */
export const inspectWorkspaceImageRequestSchema = Schema.Struct({
  imageScopeId: Schema.optional(NonEmptyString),
  ownerUserId: PersonId,
  registryId: NonEmptyString,
  /** The spec a create would send (`CreateWorkspaceRequest.spec`). */
  spec: Schema.Unknown,
});
export type InspectWorkspaceImageRequest = typeof inspectWorkspaceImageRequestSchema.Type;

export const inspectWorkspaceImageResponseSchema = Schema.Struct({
  /** The hash of the image plan the spec renders: one per distinct build input. */
  planHash: NonEmptyString,
  /** The latest image published for the plan; absent when none has been built yet. */
  publishedImage: Schema.optional(workspacePublishedImageSchema),
  publication: Schema.optional(workspacePublicationSchema),
  /** The image's per-person capability (`unknown` when none has been built yet). */
  personLayout: workspaceImagePersonLayoutSchema,
});
export type InspectWorkspaceImageResponse = typeof inspectWorkspaceImageResponseSchema.Type;

/** What a runtime does not do, with the sentence a person choosing an environment reads. */
export const runtimeUnsupportedSchema = Schema.Struct({
  supported: Schema.Literal(false),
  message: NonEmptyString,
});
export type RuntimeUnsupported = typeof runtimeUnsupportedSchema.Type;

/** Whether a runtime does one thing. A create that asks for an unsupported one is refused. */
export const runtimeCapabilitySchema = Schema.Union([
  Schema.Struct({ supported: Schema.Literal(true) }),
  runtimeUnsupportedSchema,
]);
export type RuntimeCapability = typeof runtimeCapabilitySchema.Type;

/** The CPU architectures a runtime's workspaces run on. */
export const runtimeArchitectures = ["x86_64", "aarch64"] as const;
export const runtimeArchitectureSchema = Schema.Literals(runtimeArchitectures);
export type RuntimeArchitecture = typeof runtimeArchitectureSchema.Type;

/** The managed OS families a workspace image is built from. */
export const runtimeOsFamilies = ["ubuntu", "nix", "arch", "fedora"] as const;
export type RuntimeOsFamily = (typeof runtimeOsFamilies)[number];

/**
 * What one runtime supports, from the same rules a create is refused by: a create that asks a
 * runtime for an item it marks unsupported is refused with that item's `message`.
 */
export const runtimeSupportSchema = Schema.Struct({
  runtime: Schema.Literals(runtimeAdapterIds),
  /** The managed OS families that run on this runtime (`target.os.family`). */
  os: Schema.Struct({
    ubuntu: runtimeCapabilitySchema,
    nix: runtimeCapabilitySchema,
    arch: runtimeCapabilitySchema,
    fedora: runtimeCapabilitySchema,
  }),
  /** A workspace built from a base image of its own (`target.os.family: "custom"`). */
  customImage: runtimeCapabilitySchema,
  /** Directories of the deployment's own servers bound into the workspace (mount sources). */
  hostDirectories: runtimeCapabilitySchema,
  /** Docker inside the workspace (`tooling.services.docker`). */
  docker: runtimeCapabilitySchema,
  /** The workspace run under gVisor (`runtime.ociRuntime: "runsc"`). */
  gvisor: runtimeCapabilitySchema,
  /** Kubernetes Secrets, ConfigMaps and a service account (`runtime.envFrom`, `kubernetes`). */
  clusterEnv: runtimeCapabilitySchema,
  /** A workspace started by cloning a repository (a `git` source), not from a capture. */
  gitSource: runtimeCapabilitySchema,
  /** Dotfiles sent with the create as archives (`runtime.dotfilesArchives`). */
  dotfilesArchives: runtimeCapabilitySchema,
  /** A screen (an X display) inside the workspace, and the CPU architectures it runs on. */
  screen: Schema.Union([
    Schema.Struct({
      supported: Schema.Literal(true),
      architectures: Schema.Array(runtimeArchitectureSchema),
    }),
    runtimeUnsupportedSchema,
  ]),
  /** Ports inside the workspace the runtime holds for itself: nothing else can listen on them. */
  reservedPorts: Schema.Array(Schema.Number),
  /**
   * A project's resources linked to the workspace: `live` reaches a running workspace when it is
   * linked, `next-start` only once the workspace starts again.
   */
  resources: Schema.Union([
    Schema.Struct({
      supported: Schema.Literal(true),
      attach: Schema.Literals(["live", "next-start"]),
    }),
    runtimeUnsupportedSchema,
  ]),
  /** Whether a workspace that sits idle costs money, and the sentence that says so. */
  idleCost: Schema.Struct({ charged: Schema.Boolean, message: NonEmptyString }),
  /**
   * What the runtime enforces of a network policy (`spec.networkPolicy`, `spec.brokeredSecrets`). A
   * create that asks for an unsupported item is refused, never run with less. Absent from control
   * planes that predate network policies.
   */
  networkPolicy: Schema.optional(
    Schema.Struct({
      /** The workspace in its own VM (`networkPolicy.requireVmIsolation`). */
      vmIsolation: runtimeCapabilitySchema,
      /** `networkPolicy.mode: "restricted"`. */
      restricted: runtimeCapabilitySchema,
      /** `restricted` together with Docker inside the workspace. */
      restrictedWithDocker: runtimeCapabilitySchema,
      /** Any `brokeredSecrets`, whatever the mode. */
      brokeredSecrets: runtimeCapabilitySchema,
    }),
  ),
});
export type RuntimeSupport = typeof runtimeSupportSchema.Type;

/**
 * The runtimes this install launches workspaces on, and what each supports. `default` is the one
 * a create that names no runtime (`target.runtime.family: "auto"`) runs on; it is listed first.
 * A runtime that is not listed is one this install cannot launch.
 */
export const workspaceRuntimesResponseSchema = Schema.Struct({
  default: Schema.Literals(runtimeAdapterIds),
  runtimes: Schema.Array(runtimeSupportSchema),
});
export type WorkspaceRuntimesResponse = typeof workspaceRuntimesResponseSchema.Type;

/**
 * Stable codes of a refused connected account, carried with the account's `provider` by the error
 * that refuses it (a create's or a credentials put's): `connected-account-missing`
 * (`WorkspaceNotFoundError`, 404: the person has no such account, or it is archived or someone
 * else's) and `connected-account-invalid` (`WorkspaceConflictError`, 409: the account is marked
 * invalid, or holds an unusable credential; reconnect it) and `connected-account-unsupported`
 * (`WorkspaceConflictError`, 409: the account cannot serve what was asked, such as a Claude API key at launch). Nothing was
 * written either way.
 */
export const connectedAccountRefusalCodes = [
  "connected-account-missing",
  "connected-account-invalid",
  "connected-account-unsupported",
] as const;
export type ConnectedAccountRefusalCode = (typeof connectedAccountRefusalCodes)[number];

/**
 * The providers a home holds logins for (docs/connected-accounts-design.md §6c). `pi` and
 * `opencode` are separate ChatGPT logins, written into each tool's
 * own `auth.json`.
 */
export const workspaceCredentialHomeProviders = [
  "claude",
  "codex",
  "github",
  "antigravity",
  "pi",
  "opencode",
] as const;
export type WorkspaceCredentialHomeProvider = (typeof workspaceCredentialHomeProviders)[number];

/** The connected account's provider each home provider's login is made from. */
export const workspaceCredentialHomeAccountProvider: Readonly<
  Record<WorkspaceCredentialHomeProvider, WorkspaceCredentialHomeProvider>
> = {
  claude: "claude",
  codex: "codex",
  github: "github",
  antigravity: "antigravity",
  pi: "pi",
  opencode: "opencode",
};

/**
 * Put one person's logins into one home of a RUNNING workspace (docs/connected-accounts-design.md
 * §6c). A home holds one person's logins while it is held: the first put names its person, a put
 * for anyone else is refused (`home-held`) until the home is released. sealant writes a copy of
 * each named account (no refresh token, like a launch) owned by the home's owner, mode 0600, and
 * keeps it refreshed there; GitHub is written as `<home>/.config/gh/hosts.yml`. Values are
 * connected-account ids ("cacc_…") or per-provider account names of `onBehalfOfUserId`, resolved
 * exactly as at create ("default" is the account `true` picks); `null` removes that provider's
 * login from the home (the person has not connected it). A provider left out is left as it is.
 */
export const putWorkspaceCredentialsRequestSchema = Schema.Struct({
  /** The workspace's owner (owner scope; uniform 404 otherwise). */
  ownerUserId: PersonId,
  /** The person whose logins the home holds: every named account must be theirs. */
  onBehalfOfUserId: PersonId,
  /**
   * Absolute path of the home inside the executor: a person's home, a conversation home, or
   * `/root`. Normalised, never under `/workspace`, and reached without a symbolic link. It must
   * exist; its owner owns the files.
   */
  home: NonEmptyString,
  /**
   * The home's owner, given together: a home that does not exist yet is made for them (mode 0700,
   * seeded from `/etc/skel`), so a put can run beside the `useradd` that makes its user. Without
   * them a missing home is refused (`home-unusable`).
   */
  uid: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  gid: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  claude: Schema.optional(Schema.NullOr(NonEmptyString)),
  codex: Schema.optional(Schema.NullOr(NonEmptyString)),
  github: Schema.optional(Schema.NullOr(NonEmptyString)),
  antigravity: Schema.optional(Schema.NullOr(NonEmptyString)),
  /**
   * pi's own ChatGPT login for `onBehalfOfUserId`, as the `openai-codex` entry of `<home>/.pi/agent/auth.json`. The file is merged: its
   * other entries stay, and an `openai-codex` login the person made in pi is never replaced.
   */
  pi: Schema.optional(Schema.NullOr(NonEmptyString)),
  /**
   * opencode's ChatGPT login, made the same way, as the `openai` entry of opencode's `auth.json`
   * (`<home>/.local/share/opencode/auth.json`, followed through links to where it really is, which
   * must be inside the home). A login the person made in opencode is never replaced or removed.
   */
  opencode: Schema.optional(Schema.NullOr(NonEmptyString)),
  /**
   * Write what the person has connected and leave out the rest: a provider whose account is refused
   * (`connected-account-missing`, `-invalid` or `-unsupported`) is not written, its login is removed
   * from the home as `null` would remove it, and the answer's `skipped` says which and why, instead
   * of the whole put failing. Every other refusal still fails the put. Default false.
   */
  partial: Schema.optional(Schema.Boolean),
  /**
   * The placements the person's running processes hold in this home: a provider whose slot one of
   * them holds is not written over with another login. Absent, nothing is held.
   */
  live: Schema.optional(Schema.Array(NonEmptyString)),
});
export type PutWorkspaceCredentialsRequest = typeof putWorkspaceCredentialsRequestSchema.Type;

/**
 * What a placed login spends. A key carries its last four characters; a Claude key also its file's
 * absolute path, which Claude reads through an `apiKeyHelper` such as `cat <keyPath>`. A key with an
 * endpoint carries its `baseUrl`, which nothing in the home holds: the harness's launch sets it.
 */
export const credentialPlacementLoginSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("subscription") }),
  Schema.Struct({
    kind: Schema.Literal("api-key"),
    suffix: NonEmptyString,
    keyPath: Schema.optional(NonEmptyString),
    baseUrl: Schema.optional(EndpointUrl),
  }),
]);
export type CredentialPlacementLogin = typeof credentialPlacementLoginSchema.Type;

/** One login written into one home: its id stays the same while a refresh moves its revision. */
export const credentialPlacementReceiptSchema = Schema.Struct({
  placementId: NonEmptyString,
  accountId: NonEmptyString,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  login: credentialPlacementLoginSchema,
  pinned: Schema.Boolean,
});
export type CredentialPlacementReceipt = typeof credentialPlacementReceiptSchema.Type;

/** A receipt tagged with the home provider whose slot it occupies. */
export const workspaceCredentialPlacementReceiptSchema = Schema.Struct({
  provider: Schema.Literals(workspaceCredentialHomeProviders),
  ...credentialPlacementReceiptSchema.fields,
});
export type WorkspaceCredentialPlacementReceipt =
  typeof workspaceCredentialPlacementReceiptSchema.Type;

/** One account whose copy a home holds. */
export const workspaceHomeAccountSchema = Schema.Struct({
  connectedAccountId: NonEmptyString,
  /** The account's name under its provider, as it is now. */
  name: NonEmptyString,
});
export type WorkspaceHomeAccount = typeof workspaceHomeAccountSchema.Type;

/** One home of a running workspace and the logins sealant keeps in it. */
export const workspaceCredentialHomeSchema = Schema.Struct({
  home: NonEmptyString,
  /** The one person whose logins the home holds. */
  onBehalfOfUserId: PersonId,
  /** The logins written there, one receipt each. Absent from a server without placements. */
  placements: Schema.optional(Schema.Array(workspaceCredentialPlacementReceiptSchema)),
  /**
   * By provider, the account whose login holds the provider's one file; a provider the home holds
   * no such login for is absent. Claude keys are not here: each is a placement of its own, and the
   * receipts in `placements` say which logins a home holds.
   */
  accounts: Schema.Struct({
    /** The account of Claude's subscription file, never a Claude key's. */
    claude: Schema.optional(workspaceHomeAccountSchema),
    codex: Schema.optional(workspaceHomeAccountSchema),
    github: Schema.optional(workspaceHomeAccountSchema),
    antigravity: Schema.optional(workspaceHomeAccountSchema),
    /** The pi account placed in this home. */
    pi: Schema.optional(workspaceHomeAccountSchema),
    /** The opencode account placed in this home. */
    opencode: Schema.optional(workspaceHomeAccountSchema),
  }),
});
export type WorkspaceCredentialHome = typeof workspaceCredentialHomeSchema.Type;

/** A provider a partial put left out, and why (its account's refusal). */
export const workspaceCredentialSkipSchema = Schema.Struct({
  provider: Schema.Literals(workspaceCredentialHomeProviders),
  /**
   * The account's refusal, or `login-file-unusable`: the provider's login file in the home cannot
   * be written there (not a regular file, another hard link, or really outside the home).
   */
  code: Schema.Literals([...connectedAccountRefusalCodes, "login-file-unusable"]),
  /** The refusal's words, as a whole put would have answered them. */
  message: Schema.String,
});
export type WorkspaceCredentialSkip = typeof workspaceCredentialSkipSchema.Type;

export const putWorkspaceCredentialsResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  /** The launch attempt whose executor was written. */
  runId: NonEmptyString,
  /** The home as it is after the put. */
  home: workspaceCredentialHomeSchema,
  /** A partial put's left-out providers, in the order named (empty when all were written). */
  skipped: Schema.optional(Schema.Array(workspaceCredentialSkipSchema)),
});
export type PutWorkspaceCredentialsResponse = typeof putWorkspaceCredentialsResponseSchema.Type;

/** Remove every login of one home that is neither live nor the ready one of the person's default. */
export const pruneWorkspaceCredentialsRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
  home: NonEmptyString,
  live: Schema.Array(NonEmptyString),
});
export type PruneWorkspaceCredentialsRequest = typeof pruneWorkspaceCredentialsRequestSchema.Type;
export const pruneWorkspaceCredentialsResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  runId: NonEmptyString,
  /** Absent when the home holds nothing (any more). */
  home: Schema.optional(workspaceCredentialHomeSchema),
});
export type PruneWorkspaceCredentialsResponse = typeof pruneWorkspaceCredentialsResponseSchema.Type;

/** Release one home: its login files are removed and its record deleted. */
export const releaseWorkspaceCredentialsQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
  home: NonEmptyString,
});
export type ReleaseWorkspaceCredentialsQuery = typeof releaseWorkspaceCredentialsQuerySchema.Type;

export const releaseWorkspaceCredentialsResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  runId: NonEmptyString,
  home: NonEmptyString,
  /** `false`: the home held nothing (already released); its login files were removed anyway. */
  released: Schema.Boolean,
});
export type ReleaseWorkspaceCredentialsResponse =
  typeof releaseWorkspaceCredentialsResponseSchema.Type;

export const listWorkspaceCredentialsQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
});
export type ListWorkspaceCredentialsQuery = typeof listWorkspaceCredentialsQuerySchema.Type;

/** The homes of the workspace's running executor, oldest first. */
export const listWorkspaceCredentialsResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  runId: NonEmptyString,
  homes: Schema.Array(workspaceCredentialHomeSchema),
});
export type ListWorkspaceCredentialsResponse = typeof listWorkspaceCredentialsResponseSchema.Type;

/**
 * Stable `code`s of the `WorkspaceConflictError` the credential routes answer:
 * `workspace-not-running` (no ready executor), `connected-account-invalid` (a named account is
 * marked invalid or unusable: reconnect it; `provider` names its provider),
 * `connected-account-unsupported` (this login cannot be placed in the requested home), `home-held` (the home
 * holds another person's logins: release it first; `/root` while the launch's own logins are at
 * `$HOME`, or for anyone but the workspace's owner), `home-unusable` (the home does not exist, is
 * not a directory, is reached through a symbolic link, or a login directory in it links outside
 * it), `home-busy` (another write into the home, or too many into this workspace, is still
 * running: nothing was done, try again).
 */
export const workspaceCredentialsConflictCodes = [
  "workspace-not-running",
  "connected-account-invalid",
  "connected-account-unsupported",
  "home-held",
  "home-unusable",
  "home-busy",
] as const;
export type WorkspaceCredentialsConflictCode = (typeof workspaceCredentialsConflictCodes)[number];

export const expireWorkspaceRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
  // Seconds from now until the workspace expires; null clears the TTL (never expires); omitted =
  // expire immediately (the reaper stops it on its next tick).
  ttlSeconds: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
});
export type ExpireWorkspaceRequest = typeof expireWorkspaceRequestSchema.Type;

export const expireWorkspaceResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  expiresAt: Schema.NullOr(Schema.String),
});
export type ExpireWorkspaceResponse = typeof expireWorkspaceResponseSchema.Type;

export const renameWorkspaceResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  name: NonEmptyString,
  updatedAt: Schema.String,
});
export type RenameWorkspaceResponse = typeof renameWorkspaceResponseSchema.Type;

export const clearWorkspaceSshUserResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  /** Always `null` (root) after the call. */
  sshUser: Schema.Null,
});
export type ClearWorkspaceSshUserResponse = typeof clearWorkspaceSshUserResponseSchema.Type;

export const createWorkspaceResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  name: NonEmptyString,
  status: workspaceStatusSchema,
  registryId: NonEmptyString,
  repository: NonEmptyString,
  tag: NonEmptyString,
  /** The launch attempt this create started (or, replayed, the workspace's latest). */
  runId: Schema.optional(NonEmptyString),
  /**
   * The executor, once one exists: on a fresh create there is none yet (the launch is
   * asynchronous); a replayed create carries the workspace's current one.
   */
  runtime: Schema.optional(workspaceRuntimeSchema),
  /** `true` when an earlier create with the same `idempotencyKey` made this workspace. */
  replayed: Schema.optional(Schema.Boolean),
  /** The launch identity the create named (`launchId`), recorded on its attempt. */
  launchId: Schema.optional(NonEmptyString),
  /** The control scope the create named (`controlScope`), recorded on its attempt. */
  controlScope: Schema.optional(NonEmptyString),
});
export type CreateWorkspaceResponse = typeof createWorkspaceResponseSchema.Type;

/**
 * What became of an idempotent create, by its key (owner-scoped):
 *
 *  - `pending`: a create with the key started and has not committed — it may still be in flight,
 *    or it died before it committed. A repeat of the create finishes it; `cancel` makes sure it
 *    never does. `workspaceId` names a half-made workspace a create from before this record
 *    left, which a repeat of the create completes.
 *  - `found`: the create committed; `workspaceId` (and `runId`, `launchId`) name what it made.
 *  - `cancelled`: the key was cancelled; no create with it ever commits.
 *  - `none`: no create with the key has reached this control plane (yet). Point-in-time only: a
 *    delayed request can still arrive — `cancel` is the answer that stays true.
 */
export const workspaceCreateStateSchema = Schema.Struct({
  idempotencyKey: NonEmptyString,
  state: Schema.Literals(["pending", "found", "cancelled", "none"]),
  workspaceId: Schema.optional(NonEmptyString),
  runId: Schema.optional(NonEmptyString),
  launchId: Schema.optional(NonEmptyString),
});
export type WorkspaceCreateState = typeof workspaceCreateStateSchema.Type;

export const getWorkspaceCreateQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
});
export type GetWorkspaceCreateQuery = typeof getWorkspaceCreateQuerySchema.Type;

/** Owner-scoped: cancel the create with this key, so it never commits. */
export const cancelWorkspaceCreateRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
});
export type CancelWorkspaceCreateRequest = typeof cancelWorkspaceCreateRequestSchema.Type;

/**
 * Where a workspace that is not ready yet is in its launch:
 *
 *  - `queued`: waiting for a worker to take the launch.
 *  - `image-build`: building (or finding) the workspace image. `imageBuild` says how far the build
 *    has got and when it last wrote output, when the builder reports it.
 *  - `boot`: the image is ready; the executor is starting and its daemon has not answered yet.
 *
 * `since` is when the phase started. Absent once the workspace is ready or has ended, and from
 * control planes that predate it.
 */
export const workspacePhaseSchema = Schema.Struct({
  name: Schema.Literals(["queued", "image-build", "boot"]),
  since: Schema.optional(Schema.String),
  imageBuild: Schema.optional(
    Schema.Struct({
      /** The furthest build step reached (1-based). */
      step: Schema.optional(Schema.Int),
      /** How many steps the build has. */
      steps: Schema.optional(Schema.Int),
      /** That step's instruction, shortened (`RUN apt-get update && …`). */
      stepName: Schema.optional(Schema.String),
      /** ISO-8601: when the build last wrote output. */
      progressAt: Schema.String,
      /** How long the builder lets the build go without output before it fails it as stalled. */
      stallTimeoutMs: Schema.optional(Schema.Int),
    }),
  ),
});
export type WorkspacePhase = typeof workspacePhaseSchema.Type;

export const workspaceSummarySchema = Schema.Struct({
  workspaceId: NonEmptyString,
  name: NonEmptyString,
  ownerUserId: PersonId,
  status: workspaceStatusSchema,
  registryId: Schema.optional(NonEmptyString),
  repository: Schema.optional(NonEmptyString),
  tag: Schema.optional(NonEmptyString),
  runtime: Schema.optional(workspaceRuntimeSchema),
  publishedImage: Schema.optional(workspacePublishedImageSchema),
  publication: Schema.optional(workspacePublicationSchema),
  /** See `workspaceProcessUserCapabilitySchema`. Absent from older control planes. */
  processUser: Schema.optional(workspaceProcessUserCapabilitySchema),
  error: Schema.optional(workspaceErrorSchema),
  /** Where the launch is while the workspace is not ready (see `workspacePhaseSchema`). */
  phase: Schema.optional(workspacePhaseSchema),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  startedAt: Schema.optional(Schema.String),
  finishedAt: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.String),
});
export type WorkspaceSummary = typeof workspaceSummarySchema.Type;

/**
 * What the control plane last OBSERVED of a capture-sourced workspace's drain — the FINAL flush
 * and queue polling every platform stop runs before it removes the runtime. A stop request is
 * not a stop: until the runtime is gone, this is what is happening.
 *
 *  - `draining`: the queue is still moving; the stop continues on the server.
 *  - `kept`: nothing will stop the runtime — the work is not confirmed saved (the queue stalled,
 *    a class was refused, the daemon is silent while the executor runs, or the daemon did not
 *    report its final flush complete). `detail` says which.
 *  - `saved`: the daemon reported its final flush complete; the runtime is being removed.
 *  - `gone`: the daemon is silent and the runtime reports the executor ended.
 *  - `stop-failed`: the drain let the stop through but removing the runtime failed (`detail`
 *    has the error); the control plane retries the stop.
 *  - `stopped`: the runtime was removed after its drain let it go.
 *  - `discarded`: the owner discarded the unsaved captures (`stop({ discardUnsaved: true })`);
 *    the runtime was terminated without a drain. `discard` records who asked, and when.
 *
 * `preservationStartsAt` is when the control plane starts that drain on its own ahead of the
 * runtime's deadline (`runtime.deadline`), once it has planned one.
 */
export const workspaceCaptureDrainSchema = Schema.Struct({
  state: Schema.Literals([
    "draining",
    "kept",
    "saved",
    "gone",
    "stop-failed",
    "stopped",
    "discarded",
  ]),
  detail: Schema.optional(Schema.String),
  /** ISO-8601: when this was observed. */
  observedAt: Schema.optional(Schema.String),
  /** ISO-8601: when the deadline sweep starts (or started) the final drain. */
  preservationStartsAt: Schema.optional(Schema.String),
  /** The owner's request to discard the unsaved captures: who asked, and when (ISO-8601). */
  discard: Schema.optional(
    Schema.Struct({ requestedBy: NonEmptyString, requestedAt: Schema.String }),
  ),
  /**
   * The executor is RETAINED: kept because its disk holds work not confirmed saved. `since` and
   * `reason` say when and why; recovery is attempted on a backoff (`recoveryAttempts`,
   * `nextRecoveryAt`, `lastRecoveryError`); `recoverable` says whether its runtime can restart it
   * on its own disk (Docker) or only report it (Kubernetes, MicroVM). Absent when nothing is
   * retained.
   */
  retained: Schema.optional(
    Schema.Struct({
      since: Schema.String,
      reason: Schema.String,
      recoverable: Schema.Boolean,
      recoveryAttempts: Schema.Int,
      nextRecoveryAt: Schema.optional(Schema.String),
      lastRecoveryError: Schema.optional(Schema.String),
    }),
  ),
  /**
   * The executor this observation is about: the run and its runtime identity (`resourceId` is
   * the id a stop's `completion` names).
   */
  executor: Schema.optional(
    Schema.Struct({
      runId: NonEmptyString,
      adapter: NonEmptyString,
      resourceId: NonEmptyString,
      reference: Schema.optional(NonEmptyString),
      /** The launch identity the create named for this executor (`launchId`), when it named one. */
      launchId: Schema.optional(NonEmptyString),
    }),
  ),
  /** The latest `completion` attestation accepted for this executor (see `stop`). */
  completion: Schema.optional(
    Schema.Struct({
      executorId: NonEmptyString,
      epoch: Schema.Int,
      captureN: Schema.Int,
      attestedAt: Schema.String,
      launchId: Schema.optional(NonEmptyString),
      /** When the store recorded the seal, when the attestation said. */
      sealedAt: Schema.optional(Schema.String),
      /** Where in the executor's own history the seal was made, when the attestation said. */
      origin: Schema.optional(captureExecutorOriginSchema),
    }),
  ),
});
export type WorkspaceCaptureDrain = typeof workspaceCaptureDrainSchema.Type;

export const workspaceDetailsSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  name: NonEmptyString,
  ownerUserId: PersonId,
  status: workspaceStatusSchema,
  registryId: Schema.optional(NonEmptyString),
  repository: Schema.optional(NonEmptyString),
  tag: Schema.optional(NonEmptyString),
  runtime: Schema.optional(workspaceRuntimeSchema),
  publishedImage: Schema.optional(workspacePublishedImageSchema),
  publication: Schema.optional(workspacePublicationSchema),
  /** See `workspaceProcessUserCapabilitySchema`. Absent from older control planes. */
  processUser: Schema.optional(workspaceProcessUserCapabilitySchema),
  error: Schema.optional(workspaceErrorSchema),
  /** Where the launch is while the workspace is not ready (see `workspacePhaseSchema`). */
  phase: Schema.optional(workspacePhaseSchema),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  startedAt: Schema.optional(Schema.String),
  finishedAt: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.String),
  spec: Schema.optional(Schema.Unknown),
  /**
   * The current runtime's capture drain as last observed (see `workspaceCaptureDrainSchema`).
   * Absent while no drain or preservation schedule exists, and from older control planes.
   */
  captureDrain: Schema.optional(workspaceCaptureDrainSchema),
});
export type WorkspaceDetails = typeof workspaceDetailsSchema.Type;

/**
 * Owner scoping on a single read: the workspace must belong to `ownerUserId` (uniform 404).
 * Optional on the wire for older callers; the control plane requires it.
 */
export const getWorkspaceQuerySchema = Schema.Struct({
  ownerUserId: Schema.optional(PersonId),
});
export type GetWorkspaceQuery = typeof getWorkspaceQuerySchema.Type;

export const listWorkspacesQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
  status: Schema.optional(workspaceStatusSchema),
  limit: Schema.optional(NonEmptyString),
  /** Only the owner's workspace created with this `idempotencyKey` (none or one item). */
  idempotencyKey: Schema.optional(NonEmptyString),
});
export type ListWorkspacesQuery = typeof listWorkspacesQuerySchema.Type;

export const listWorkspacesResponseSchema = Schema.Struct({
  items: Schema.Array(workspaceSummarySchema),
});
export type ListWorkspacesResponse = typeof listWorkspacesResponseSchema.Type;

export const listWorkspaceAttemptsQuerySchema = Schema.Struct({
  ownerUserId: Schema.optional(PersonId),
  limit: Schema.optional(NonEmptyString),
});
export type ListWorkspaceAttemptsQuery = typeof listWorkspaceAttemptsQuerySchema.Type;

export const workspaceAttemptSummarySchema = Schema.Struct({
  attemptId: NonEmptyString,
  relation: Schema.Literals(["launch", "rebuild", "retry", "resume"]),
  status: workspaceStatusSchema,
  triggerType: Schema.Literals(["manual", "schedule", "api", "retry"]),
  triggerRef: Schema.optional(NonEmptyString),
  runtime: Schema.optional(workspaceRuntimeSchema),
  publishedImage: Schema.optional(workspacePublishedImageSchema),
  publication: Schema.optional(workspacePublicationSchema),
  error: Schema.optional(workspaceErrorSchema),
  spec: Schema.optional(Schema.Unknown),
  queuedAt: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  linkedAt: Schema.String,
  startedAt: Schema.optional(Schema.String),
  finishedAt: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type WorkspaceAttemptSummary = typeof workspaceAttemptSummarySchema.Type;

export const listWorkspaceAttemptsResponseSchema = Schema.Struct({
  items: Schema.Array(workspaceAttemptSummarySchema),
});
export type ListWorkspaceAttemptsResponse = typeof listWorkspaceAttemptsResponseSchema.Type;

export const listWorkspaceEventsQuerySchema = Schema.Struct({
  ownerUserId: Schema.optional(PersonId),
  limit: Schema.optional(NonEmptyString),
});
export type ListWorkspaceEventsQuery = typeof listWorkspaceEventsQuerySchema.Type;

export const workspaceEventTypeSchema = Schema.Literals([
  "workspace.created",
  "attempt.queued",
  "attempt.running",
  "attempt.succeeded",
  "attempt.failed",
  "attempt.cancelled",
  "image.published",
  "runtime.pending",
  "runtime.running",
  "runtime.ready",
  "runtime.failed",
  "runtime.stopped",
]);
export type WorkspaceEventType = typeof workspaceEventTypeSchema.Type;

export const workspaceEventSchema = Schema.Struct({
  eventId: NonEmptyString,
  workspaceId: NonEmptyString,
  attemptId: Schema.optional(NonEmptyString),
  type: workspaceEventTypeSchema,
  occurredAt: Schema.String,
  message: Schema.optional(Schema.String),
  data: Schema.optional(Schema.Unknown),
});
export type WorkspaceEvent = typeof workspaceEventSchema.Type;

export const listWorkspaceEventsResponseSchema = Schema.Struct({
  items: Schema.Array(workspaceEventSchema),
});
export type ListWorkspaceEventsResponse = typeof listWorkspaceEventsResponseSchema.Type;

export const workspaceGatewayHeadersSchema = Schema.Struct({
  // Authenticates the gateway as a trusted caller of this internal endpoint.
  "x-sealant-gateway-token": Schema.optional(NonEmptyString),
  // Identifies the client principal (the SSH key's owner). The API authorizes principal x workspace
  // before returning a control target (gateway-spec §3.4).
  "x-sealant-principal-id": Schema.optional(PersonId),
  // `1` from a gateway that runs a workspace's SSH sessions as its `sshUser`. A workspace with a
  // user answers no target to a gateway without it, which would run the session as root.
  "x-sealant-gateway-ssh-user": Schema.optional(NonEmptyString),
  // The fingerprint (`SHA256:…`) of the registered key the client logged in with. When it is
  // named, the API answers a target only while that key is still registered to the principal, so
  // removing a key ends what connections opened with it can still open.
  "x-sealant-ssh-key-fingerprint": Schema.optional(NonEmptyString),
});
export type WorkspaceGatewayHeaders = typeof workspaceGatewayHeadersSchema.Type;

/**
 * Apply an updated network policy to a workspace ("Apply updated policy", §7.3): its pinned policy
 * and brokered secrets are replaced, and a running egress proxy takes them at once. Revocations
 * always win: a secret id or host revoked earlier stays refused whatever this policy lists, so a
 * secret is granted again only under a new `secretId`. `brokeredSecretValues` carries a value for
 * every `secretRef` the new secrets name (values already held are not sent again only when no
 * secret is listed).
 */
export const applyWorkspaceNetworkPolicyRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
  networkPolicy: networkPolicySchema,
  brokeredSecrets: Schema.optional(brokeredSecretsSchema),
  brokeredSecretValues: Schema.optional(brokeredSecretValuesSchema),
}).check(
  Schema.makeFilter(
    (request: {
      readonly brokeredSecrets?: readonly BrokeredSecret[] | undefined;
      readonly brokeredSecretValues?: Readonly<Record<string, string>> | undefined;
    }) => [
      ...brokeredSecretValuesProblems(
        request.brokeredSecrets ?? [],
        request.brokeredSecretValues ?? {},
      ),
    ],
    policyRefusalWords,
  ),
);
export type ApplyWorkspaceNetworkPolicyRequest =
  typeof applyWorkspaceNetworkPolicyRequestSchema.Type;

/**
 * What became of a policy update or a revocation on the workspace's running executor:
 *
 * - `enforced`: its egress proxy confirmed it (a revocation: after closing every matching stream).
 * - `pending`: it is stored, and the proxy has not confirmed it yet (it could not be reached). The
 *   worker keeps pushing it; a revocation's unreachable proxy is killed, so nothing it revoked
 *   stays reachable.
 * - `next-start`: it is stored, and no egress proxy runs for the workspace now (not running, or
 *   running without one): it applies when the workspace next starts.
 */
export const workspaceNetworkPolicyEnforcementSchema = Schema.Literals([
  "enforced",
  "pending",
  "next-start",
]);
export type WorkspaceNetworkPolicyEnforcement = typeof workspaceNetworkPolicyEnforcementSchema.Type;

export const applyWorkspaceNetworkPolicyResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  policyHash: NonEmptyString,
  /** The workspace's revocation watermark: every revocation up to it holds. */
  revocationWatermark: Schema.Int,
  enforcement: workspaceNetworkPolicyEnforcementSchema,
  /** Streams the proxy closed because the new policy no longer allows them (`enforced` only). */
  closed: Schema.optional(Schema.Int),
});
export type ApplyWorkspaceNetworkPolicyResponse =
  typeof applyWorkspaceNetworkPolicyResponseSchema.Type;

/**
 * Revoke access on a workspace, durably: brokered secrets by id, hosts, or `all` grants. The
 * revocation is stored first, under a new revocation watermark, and holds for the workspace's life,
 * restarts included; a running egress proxy drops it and closes every matching stream before this
 * answers `enforced`. At least one of `secretIds`, `hosts` and `all`.
 */
export const revokeWorkspaceAccessRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
  secretIds: Schema.optional(Schema.Array(NonEmptyString)),
  hosts: Schema.optional(Schema.Array(NonEmptyString)),
  all: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter(
    (request: {
      readonly secretIds?: readonly string[] | undefined;
      readonly hosts?: readonly string[] | undefined;
      readonly all?: boolean | undefined;
    }) =>
      (request.secretIds?.length ?? 0) === 0 &&
      (request.hosts?.length ?? 0) === 0 &&
      request.all !== true
        ? "revocation: name secretIds, hosts or all"
        : // A tombstone the proxy cannot read would refuse every later policy: refused here.
          (request.hosts ?? [])
            .filter((host) => canonicalRevocationHost(host) === undefined)
            .map((host) => `revocation: \`${host}\` is not a host a policy can name`),
    policyRefusalWords,
  ),
);
export type RevokeWorkspaceAccessRequest = typeof revokeWorkspaceAccessRequestSchema.Type;

export const revokeWorkspaceAccessResponseSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  /** The watermark this revocation is stored under. */
  revocationWatermark: Schema.Int,
  enforcement: workspaceNetworkPolicyEnforcementSchema,
  /** Streams the proxy closed (`enforced` only). */
  closed: Schema.optional(Schema.Int),
});
export type RevokeWorkspaceAccessResponse = typeof revokeWorkspaceAccessResponseSchema.Type;

export const getWorkspaceNetworkPolicyQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
});
export type GetWorkspaceNetworkPolicyQuery = typeof getWorkspaceNetworkPolicyQuerySchema.Type;

/** One stored revocation. */
export const workspaceAccessRevocationSchema = Schema.Struct({
  revocationWatermark: Schema.Int,
  kind: Schema.Literals(["secret", "host", "all"]),
  /** The secret id or host; absent for `all`. */
  target: Schema.optional(NonEmptyString),
  revokedAt: NonEmptyString,
});
export type WorkspaceAccessRevocation = typeof workspaceAccessRevocationSchema.Type;

/**
 * A workspace's pinned network policy, its brokered secrets (never their values), every revocation
 * it holds, and what its running egress proxy last confirmed. `networkPolicy` is absent for a
 * workspace created without one.
 */
export const workspaceNetworkPolicySchema = Schema.Struct({
  workspaceId: NonEmptyString,
  networkPolicy: Schema.optional(networkPolicySchema),
  brokeredSecrets: brokeredSecretsSchema,
  revocationWatermark: Schema.Int,
  revocations: Schema.Array(workspaceAccessRevocationSchema),
  /** The current run's egress proxy; absent when the workspace has none. */
  proxy: Schema.optional(
    Schema.Struct({
      runId: NonEmptyString,
      /** The policy hash and watermark the proxy last confirmed; absent before its first. */
      confirmedPolicyHash: Schema.optional(NonEmptyString),
      confirmedRevocationWatermark: Schema.optional(Schema.Int),
    }),
  ),
});
export type WorkspaceNetworkPolicy = typeof workspaceNetworkPolicySchema.Type;

export class WorkspaceBadRequestError extends Schema.TaggedError<WorkspaceBadRequestError>()(
  "WorkspaceBadRequestError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 400 },
) {}

/**
 * Kubernetes-only create-time inputs (cluster env sources `runtime.envFrom`, a workspace
 * `kubernetes.serviceAccountName`) on a deployment whose workspaces do not run on Kubernetes.
 * Refused synchronously at POST /v1/workspaces — no workspace row, no build job, no failure
 * minutes later. The stable `code` doubles as the SDK consumer's capability probe: mapping this
 * code is how a caller learns the install cannot resolve cluster bindings, instead of trusting a
 * config flag that can lie.
 */
export class WorkspaceRuntimeEnvReferencesUnsupportedError extends Schema.TaggedError<WorkspaceRuntimeEnvReferencesUnsupportedError>()(
  "WorkspaceRuntimeEnvReferencesUnsupportedError",
  {
    message: Schema.String,
    code: Schema.Literals(["runtime-env-references-unsupported"]),
  },
  { httpApiStatus: 422 },
) {}

/** A native runtime requirement refused before any new create is reserved. */
export class WorkspaceRuntimeRequirementUnsupportedError extends Schema.TaggedError<WorkspaceRuntimeRequirementUnsupportedError>()(
  "WorkspaceRuntimeRequirementUnsupportedError",
  {
    message: Schema.String,
    code: Schema.Literals([
      "runtime-os-unsupported",
      "runtime-requirement-unsupported",
      "workspace-docker-unsupported",
    ]),
  },
  { httpApiStatus: 422 },
) {}

/**
 * `services.docker` requested on an install whose workspace runtime cannot serve it. Kubernetes
 * needs its operator-enabled rootless sidecar. Lambda MicroVMs need a separate Docker-capable
 * image, leaving the default image at its restricted Linux capability set. Refused synchronously
 * at POST /v1/workspaces; the stable `code` is the consumer's capability probe.
 */
export class WorkspaceDockerServiceUnsupportedError extends Schema.TaggedError<WorkspaceDockerServiceUnsupportedError>()(
  "WorkspaceDockerServiceUnsupportedError",
  {
    message: Schema.String,
    code: Schema.Literals(["workspace-docker-unsupported"]),
  },
  { httpApiStatus: 422 },
) {}

export class WorkspaceUnauthorizedError extends Schema.TaggedError<WorkspaceUnauthorizedError>()(
  "WorkspaceUnauthorizedError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 401 },
) {}

/**
 * The SSH key the gateway named (`x-sealant-ssh-key-fingerprint`) is no longer registered to the
 * principal: removed, or registered since to someone else. Its own tag, so the gateway ends the
 * connections opened with the key on this refusal alone, never on another 401 (a gateway token
 * mismatch while the API and the gateway roll).
 */
export class WorkspaceSshKeyNoLongerRegisteredError extends Schema.TaggedError<WorkspaceSshKeyNoLongerRegisteredError>()(
  "WorkspaceSshKeyNoLongerRegisteredError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 401 },
) {}

/**
 * `sshAsOwner` refused: the owner is bound to no person (`ssh-owner-unbound`), the create carries no
 * capture owner map (`ssh-owner-needs-owner-map`), or the owner map or `credentialsHome` does not
 * give the owner's bound person their own uid and home (`ssh-owner-mismatch`). Names no path.
 */
export class WorkspaceSshOwnerRefusedError extends Schema.TaggedError<WorkspaceSshOwnerRefusedError>()(
  "WorkspaceSshOwnerRefusedError",
  {
    message: Schema.String,
    code: Schema.Literals(["ssh-owner-unbound", "ssh-owner-needs-owner-map", "ssh-owner-mismatch"]),
  },
  { httpApiStatus: 403 },
) {}

export class WorkspaceForbiddenError extends Schema.TaggedError<WorkspaceForbiddenError>()(
  "WorkspaceForbiddenError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 403 },
) {}

export class WorkspaceNotFoundError extends Schema.TaggedError<WorkspaceNotFoundError>()(
  "WorkspaceNotFoundError",
  {
    message: Schema.String,
    /** A stable reason, where one applies (`connected-account-missing`). */
    code: Schema.optional(NonEmptyString),
    /** The provider of the connected account the reason is about. */
    provider: Schema.optional(connectedAccountProviderSchema),
  },
  { httpApiStatus: 404 },
) {}

export class WorkspaceConflictError extends Schema.TaggedError<WorkspaceConflictError>()(
  "WorkspaceConflictError",
  {
    message: Schema.String,
    /** A stable reason, where one applies (`create-cancelled`: the create's key was cancelled). */
    code: Schema.optional(NonEmptyString),
    /** The provider of the connected account the reason is about (`connected-account-invalid`). */
    provider: Schema.optional(connectedAccountProviderSchema),
  },
  { httpApiStatus: 409 },
) {}

export class WorkspaceBadGatewayError extends Schema.TaggedError<WorkspaceBadGatewayError>()(
  "WorkspaceBadGatewayError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 502 },
) {
  get isRetryable(): true {
    return true;
  }
}

export class WorkspaceServiceUnavailableError extends Schema.TaggedError<WorkspaceServiceUnavailableError>()(
  "WorkspaceServiceUnavailableError",
  {
    message: Schema.String,
    code: Schema.optional(NonEmptyString),
  },
  { httpApiStatus: 503 },
) {
  /** Permanent capability refusals (e.g. `unsupported-runtime`, `gateway-unavailable`) carry a `code`. */
  get isRetryable(): boolean {
    return this.code === undefined;
  }
}

export class WorkspaceInternalServerError extends Schema.TaggedError<WorkspaceInternalServerError>()(
  "WorkspaceInternalServerError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 500 },
) {
  get isRetryable(): true {
    return true;
  }
}

const workspaceIdParams = Schema.Struct({ workspaceId: NonEmptyString });
const idempotencyKeyParams = Schema.Struct({ idempotencyKey: NonEmptyString });

export const WorkspacesGroup = HttpApiGroup.make("workspaces")
  .add(
    HttpApiEndpoint.post("createWorkspace", "/", {
      headers: createWorkspaceHeadersSchema,
      payload: createWorkspaceRequestSchema,
      success: createWorkspaceResponseSchema.pipe(HttpApiSchema.status(202)),
      error: [
        BudgetExceededError,
        WorkspaceBadRequestError,
        WorkspaceRuntimeEnvReferencesUnsupportedError,
        WorkspaceDockerServiceUnsupportedError,
        WorkspaceRuntimeRequirementUnsupportedError,
        WorkspaceForbiddenError,
        WorkspaceSshOwnerRefusedError,
        WorkspaceNotFoundError,
        // Selected connected account exists but is not usable (status "invalid").
        WorkspaceConflictError,
        WorkspaceBadGatewayError,
        WorkspaceServiceUnavailableError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // What became of an idempotent create, by its key (owner-scoped).
    HttpApiEndpoint.get("getWorkspaceCreate", "/idempotency-keys/:idempotencyKey", {
      params: idempotencyKeyParams,
      query: getWorkspaceCreateQuerySchema,
      success: workspaceCreateStateSchema,
      error: [WorkspaceBadRequestError, WorkspaceInternalServerError],
    }),
  )
  .add(
    // Cancel an idempotent create by its key: a create with it never commits afterwards (a
    // delayed original request included). `found` when it had already committed.
    HttpApiEndpoint.post("cancelWorkspaceCreate", "/idempotency-keys/:idempotencyKey/cancel", {
      params: idempotencyKeyParams,
      payload: cancelWorkspaceCreateRequestSchema,
      success: workspaceCreateStateSchema,
      error: [WorkspaceBadRequestError, WorkspaceInternalServerError],
    }),
  )
  .add(
    // Synchronous: the daemon applies the bind over the control connection before this answers.
    HttpApiEndpoint.post("bindWorkspace", "/:workspaceId/bind", {
      params: workspaceIdParams,
      payload: bindWorkspaceRequestSchema,
      success: workspaceBindsSchema,
      error: [
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // No live runtime to bind in (never launched, mid-launch, or the daemon refused).
        WorkspaceConflictError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Synchronous: the daemon flushes over the control connection before this answers.
    HttpApiEndpoint.post("flushWorkspaceCapture", "/:workspaceId/capture/flush", {
      params: workspaceIdParams,
      payload: flushWorkspaceCaptureRequestSchema,
      success: workspaceCaptureStatusSchema,
      error: [
        // Not a capture-sourced workspace.
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // No live runtime to flush (never launched, mid-launch, or the daemon refused).
        WorkspaceConflictError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Synchronous: one `capture.status` round trip over the control connection; flushes nothing.
    HttpApiEndpoint.get("getWorkspaceCaptureStatus", "/:workspaceId/capture", {
      params: workspaceIdParams,
      query: getWorkspaceCaptureStatusQuerySchema,
      success: workspaceCaptureStatusSchema,
      error: [
        // Not a capture-sourced workspace.
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // No live runtime to ask (never launched, mid-launch, gone, or the daemon refused).
        WorkspaceConflictError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Synchronous: the daemon re-plans and delta-materialises over the control connection before
    // this answers.
    HttpApiEndpoint.post("replanWorkspaceCapture", "/:workspaceId/capture/replan", {
      params: workspaceIdParams,
      payload: replanWorkspaceCaptureRequestSchema,
      success: workspaceCaptureReplannedSchema,
      error: [
        // Not a capture-sourced workspace.
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // No live runtime to re-plan (never launched, mid-launch, or the daemon refused).
        WorkspaceConflictError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Async like createWorkspace: 202 + the queued run resource; poll `GET /v1/runs/:runId` to
    // completion, then read exit codes / scrollback from the run record.
    HttpApiEndpoint.post("execWorkspace", "/:workspaceId/exec", {
      params: workspaceIdParams,
      payload: execWorkspaceRequestSchema,
      success: runSchema.pipe(HttpApiSchema.status(202)),
      error: [
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // The workspace has never launched a runtime — nothing to exec in yet; or a `user`, which
        // this route refuses (`user-unsupported`): see `execWorkspaceAsUser`.
        WorkspaceConflictError,
        // Shared with `execWorkspaceAsUser`'s handler; this route never reaches the executor first.
        WorkspaceBadGatewayError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // `execWorkspace` with every command run as a Linux user: 202 + the queued run.
    HttpApiEndpoint.post("execWorkspaceAsUser", "/:workspaceId/exec-as-user", {
      params: workspaceIdParams,
      payload: execWorkspaceAsUserRequestSchema,
      success: runSchema.pipe(HttpApiSchema.status(202)),
      error: [
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // The executor cannot run a process as the user (`user-unsupported`, the message saying
        // why), or none is running (`workspace-not-running`).
        WorkspaceConflictError,
        // The executor did not answer whether the user may run a process.
        WorkspaceBadGatewayError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // `execWorkspace` answered in its request once the run settles: 200 + the run + each
    // command's exit and output. Nothing is queued.
    HttpApiEndpoint.post("execWorkspaceSync", "/:workspaceId/exec-sync", {
      params: workspaceIdParams,
      payload: execWorkspaceRequestSchema,
      success: execWorkspaceSyncResponseSchema,
      error: [
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // As `execWorkspace`; also `workspace-not-running` when no executor is ready to exec in.
        WorkspaceConflictError,
        // The executor did not answer the exec's checks in time, or cannot be reached from here.
        WorkspaceBadGatewayError,
        // The run's record could not be written or read; the message says whether to ask again.
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // `execWorkspaceSync` with every command run as a Linux user, as `execWorkspaceAsUser`.
    HttpApiEndpoint.post("execWorkspaceSyncAsUser", "/:workspaceId/exec-sync-as-user", {
      params: workspaceIdParams,
      payload: execWorkspaceAsUserRequestSchema,
      success: execWorkspaceSyncResponseSchema,
      error: [
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // The executor cannot run a process as the user (`user-unsupported`), or none is running
        // (`workspace-not-running`).
        WorkspaceConflictError,
        WorkspaceBadGatewayError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Async like exec: 202 + the queued run once the archives are staged; poll `GET /v1/runs/:runId`.
    HttpApiEndpoint.post("applyWorkspaceDotfiles", "/:workspaceId/dotfiles", {
      params: workspaceIdParams,
      payload: applyWorkspaceDotfilesRequestSchema,
      success: runSchema.pipe(HttpApiSchema.status(202)),
      error: [
        // Root, a malformed home, a URL with a credential, or nothing to apply.
        WorkspaceBadRequestError,
        // Only a service key may apply a person's dotfiles.
        WorkspaceForbiddenError,
        WorkspaceNotFoundError,
        // See `workspaceDotfilesConflictCodes`.
        WorkspaceConflictError,
        // The executor did not confirm the staging.
        WorkspaceBadGatewayError,
        // sealant cannot reach the executor.
        WorkspaceServiceUnavailableError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Async: 202 = the stop was accepted and enqueued; the worker removes the container and the
    // workspace transitions to "stopped". Idempotent — stopping a stopped workspace is a no-op 202.
    HttpApiEndpoint.post("stopWorkspace", "/:workspaceId/stop", {
      params: workspaceIdParams,
      payload: stopWorkspaceRequestSchema,
      success: stopWorkspaceResponseSchema.pipe(HttpApiSchema.status(202)),
      error: [
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // The workspace has never launched a runtime — nothing to stop yet.
        WorkspaceConflictError,
        WorkspaceBadGatewayError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Async: 202 = a recovery attempt of the workspace's retained executor is due now; the worker
    // restarts it on its own disk where the runtime can, drains it with a FINAL flush and only
    // then removes it. Nothing retained = `not-retained`, nothing done.
    HttpApiEndpoint.post("recoverWorkspace", "/:workspaceId/recover", {
      params: workspaceIdParams,
      payload: recoverWorkspaceRequestSchema,
      success: recoverWorkspaceResponseSchema.pipe(HttpApiSchema.status(202)),
      error: [
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        WorkspaceConflictError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Async: 202 + the new attempt id. Restart = stop the current runtime (if any) and drive a
    // fresh launch from the same resolved spec — a new container, no filesystem carry-over.
    HttpApiEndpoint.post("restartWorkspace", "/:workspaceId/restart", {
      params: workspaceIdParams,
      payload: restartWorkspaceRequestSchema,
      success: restartWorkspaceResponseSchema.pipe(HttpApiSchema.status(202)),
      error: [
        BudgetExceededError,
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // The workspace has never launched (no spec to relaunch from) or is mid-launch.
        WorkspaceConflictError,
        WorkspaceBadGatewayError,
        WorkspaceServiceUnavailableError,
        // The recorded spec asks for what its runtime does not support (now), as a create would.
        WorkspaceRuntimeRequirementUnsupportedError,
        WorkspaceRuntimeEnvReferencesUnsupportedError,
        WorkspaceDockerServiceUnsupportedError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Synchronous: stored, then pushed to the running egress proxy before this answers.
    HttpApiEndpoint.put("applyWorkspaceNetworkPolicy", "/:workspaceId/network-policy", {
      params: workspaceIdParams,
      payload: applyWorkspaceNetworkPolicyRequestSchema,
      success: applyWorkspaceNetworkPolicyResponseSchema,
      error: [
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // The runtime the workspace runs on cannot enforce the policy (a brokered secret where no
        // proxy runs, VM isolation on a container runtime).
        WorkspaceRuntimeRequirementUnsupportedError,
        // SEALANT_CREDENTIALS_KEY is not configured, so brokered values cannot be sealed.
        WorkspaceServiceUnavailableError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Synchronous: the revocation is stored first, then the proxy closes matching streams.
    HttpApiEndpoint.post("revokeWorkspaceAccess", "/:workspaceId/network-policy/revocations", {
      params: workspaceIdParams,
      payload: revokeWorkspaceAccessRequestSchema,
      success: revokeWorkspaceAccessResponseSchema,
      error: [
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        // A host revocation on a runtime that runs no egress proxy, which alone refuses a host.
        WorkspaceRuntimeRequirementUnsupportedError,
        WorkspaceServiceUnavailableError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.get("getWorkspaceNetworkPolicy", "/:workspaceId/network-policy", {
      params: workspaceIdParams,
      query: getWorkspaceNetworkPolicyQuerySchema,
      success: workspaceNetworkPolicySchema,
      error: [WorkspaceNotFoundError, WorkspaceInternalServerError],
    }),
  )
  .add(
    // A read, before any create: the runtimes this install launches and what each supports.
    HttpApiEndpoint.get("listWorkspaceRuntimes", "/runtimes", {
      success: workspaceRuntimesResponseSchema,
      error: [WorkspaceInternalServerError],
    }),
  )
  .add(
    // A read: plans the spec as a build would and looks up what was published for it.
    HttpApiEndpoint.post("inspectWorkspaceImage", "/image", {
      payload: inspectWorkspaceImageRequestSchema,
      success: inspectWorkspaceImageResponseSchema,
      error: [
        WorkspaceBadRequestError,
        WorkspaceNotFoundError,
        WorkspaceRuntimeRequirementUnsupportedError,
        WorkspaceServiceUnavailableError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Synchronous: the files are written over the control connection before this answers.
    HttpApiEndpoint.post("putWorkspaceCredentials", "/:workspaceId/credentials", {
      params: workspaceIdParams,
      payload: putWorkspaceCredentialsRequestSchema,
      success: putWorkspaceCredentialsResponseSchema,
      error: [
        // A malformed home, or nothing to do.
        WorkspaceBadRequestError,
        // The caller may not act for the people named (only a service key may).
        WorkspaceForbiddenError,
        // The workspace, or a named account (`connected-account-missing` with its `provider`).
        WorkspaceNotFoundError,
        // See `workspaceCredentialsConflictCodes`.
        WorkspaceConflictError,
        // The executor did not confirm the write.
        WorkspaceBadGatewayError,
        // SEALANT_CREDENTIALS_KEY is not configured, or sealant cannot reach the executor.
        WorkspaceServiceUnavailableError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Synchronous: the files are removed before this answers. Idempotent.
    HttpApiEndpoint.delete("releaseWorkspaceCredentials", "/:workspaceId/credentials", {
      params: workspaceIdParams,
      query: releaseWorkspaceCredentialsQuerySchema,
      success: releaseWorkspaceCredentialsResponseSchema,
      error: [
        // A malformed home, or nothing to do.
        WorkspaceBadRequestError,
        // The caller may not act for the people named (only a service key may).
        WorkspaceForbiddenError,
        // The workspace or a named account (unknown, someone else's, archived).
        WorkspaceNotFoundError,
        // See `workspaceCredentialsConflictCodes`.
        WorkspaceConflictError,
        // The executor did not confirm the write.
        WorkspaceBadGatewayError,
        // SEALANT_CREDENTIALS_KEY is not configured, or sealant cannot reach the executor.
        WorkspaceServiceUnavailableError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("pruneWorkspaceCredentials", "/:workspaceId/credentials/prune", {
      params: workspaceIdParams,
      payload: pruneWorkspaceCredentialsRequestSchema,
      success: pruneWorkspaceCredentialsResponseSchema,
      error: [
        WorkspaceBadRequestError,
        WorkspaceForbiddenError,
        WorkspaceNotFoundError,
        WorkspaceConflictError,
        WorkspaceBadGatewayError,
        WorkspaceServiceUnavailableError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.get("listWorkspaceCredentials", "/:workspaceId/credentials", {
      params: workspaceIdParams,
      query: listWorkspaceCredentialsQuerySchema,
      success: listWorkspaceCredentialsResponseSchema,
      error: [
        WorkspaceForbiddenError,
        WorkspaceNotFoundError,
        WorkspaceConflictError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .add(
    // Synchronous: sets (or clears) the workspace TTL column; the worker reaper enforces it.
    HttpApiEndpoint.post("expireWorkspace", "/:workspaceId/expire", {
      params: workspaceIdParams,
      payload: expireWorkspaceRequestSchema,
      success: expireWorkspaceResponseSchema,
      error: [WorkspaceBadRequestError, WorkspaceNotFoundError, WorkspaceInternalServerError],
    }),
  )
  .add(
    HttpApiEndpoint.patch("renameWorkspace", "/:workspaceId/name", {
      params: workspaceIdParams,
      payload: renameWorkspaceRequestSchema,
      success: renameWorkspaceResponseSchema,
      error: [WorkspaceNotFoundError, WorkspaceInternalServerError],
    }),
  )
  .add(
    HttpApiEndpoint.delete("clearWorkspaceSshUser", "/:workspaceId/ssh-user", {
      params: workspaceIdParams,
      query: clearWorkspaceSshUserQuerySchema,
      success: clearWorkspaceSshUserResponseSchema,
      error: [WorkspaceNotFoundError, WorkspaceInternalServerError],
    }),
  )
  .add(
    HttpApiEndpoint.get("listWorkspaces", "/", {
      query: listWorkspacesQuerySchema,
      success: listWorkspacesResponseSchema,
      error: [WorkspaceBadRequestError, WorkspaceInternalServerError],
    }),
  )
  .add(
    HttpApiEndpoint.get("getWorkspace", "/:workspaceId", {
      params: workspaceIdParams,
      query: getWorkspaceQuerySchema,
      success: workspaceDetailsSchema,
      error: [WorkspaceNotFoundError, WorkspaceInternalServerError],
    }),
  )
  .add(
    HttpApiEndpoint.get("listWorkspaceAttempts", "/:workspaceId/attempts", {
      params: workspaceIdParams,
      query: listWorkspaceAttemptsQuerySchema,
      success: listWorkspaceAttemptsResponseSchema,
      error: [WorkspaceBadRequestError, WorkspaceNotFoundError, WorkspaceInternalServerError],
    }),
  )
  .add(
    HttpApiEndpoint.get("listWorkspaceEvents", "/:workspaceId/events", {
      params: workspaceIdParams,
      query: listWorkspaceEventsQuerySchema,
      success: listWorkspaceEventsResponseSchema,
      error: [WorkspaceBadRequestError, WorkspaceNotFoundError, WorkspaceInternalServerError],
    }),
  )
  .add(
    HttpApiEndpoint.get("getWorkspaceSshTarget", "/:workspaceId/ssh-target", {
      params: workspaceIdParams,
      headers: workspaceGatewayHeadersSchema,
      success: workspaceSshTargetSchema,
      error: [
        WorkspaceUnauthorizedError,
        WorkspaceSshKeyNoLongerRegisteredError,
        WorkspaceNotFoundError,
        WorkspaceConflictError,
        WorkspaceServiceUnavailableError,
        WorkspaceInternalServerError,
      ],
    }),
  )
  .annotate(
    OpenApi.Description,
    "Workspace lifecycle, attempts, events, and runtime routing endpoints.",
  );
