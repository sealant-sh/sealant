/**
 * The Sealant SDK public type surface.
 *
 * This is the fluent object model the marketing site commits to verbatim:
 *
 *   const workspace = await sealant.workspaces.create({ repository, harness: opencode() })
 *   const run = await workspace.harness.run("Round invoice totals once, after applying the discount.")
 *   await run.record.replay()
 *
 * Design rule (load-bearing): these public types are HAND-WRITTEN and DECOUPLED from the Effect-core
 * and `@sealant/telemetry` internal shapes. The facade maps internal data onto these types so the
 * public surface stays stable across Effect-v4-beta churn and internal read-model changes. The whole
 * surface is typed NOW — including operations not yet implemented in the current slice — so callers
 * compile against a stable contract from day one (unimplemented paths reject with
 * `SealantNotImplementedError` at runtime, see `./errors.js`).
 */

import type {
  ReadableStream as NodeReadableStream,
  WritableStream as NodeWritableStream,
} from "node:stream/web";

import type {
  BoatKeyProof,
  BoatKeyReport,
  WorkspacePublication as WireWorkspacePublication,
  ConnectedAccountLogin,
  ConnectedAccountLoginClass,
  EndpointUrl,
  ForwardBinding,
  ForwardResetReason,
} from "@sealant/api-contracts";
import type { BrokeredSecret, NetworkPolicy } from "@sealant/api-contracts/network-policy";

// ---------------------------------------------------------------------------------------------
// Client construction
// ---------------------------------------------------------------------------------------------

/** A request hint. Interactive requests may use the server's reserved capacity. */
export type RequestPriority = "normal" | "interactive";

/**
 * Public client configuration. Intentionally minimal: a base URL and an API key. Host-local
 * concerns required by the current slice (owner identity, registry, direct database access) live in
 * a separate internal config and never leak into this published type — see `./internal-config.ts`
 * when the Effect core lands.
 */
export interface SealantConfig {
  /**
   * Request priority, resolved at each HTTP dispatch. A configured value or provider overrides
   * operation defaults. When unset, requests use normal priority and controls use interactive.
   */
  readonly requestPriority?: RequestPriority | (() => RequestPriority);
  /** Base URL of the Sealant control-plane API (e.g. `http://localhost:8080`). */
  readonly baseUrl: string;
  /**
   * Bearer secret for authenticated deployments: a SERVICE KEY (`SEALANT_SERVICE_KEYS` on the
   * control plane — lets this client act on behalf of any `ownerUserId`) or a scoped user access
   * token (session surface only). Optional for a localhost demo with no auth.
   */
  readonly apiKey?: string;
  /**
   * The user every call is attributed to. A product that owns its own login builds ONE client per
   * user with that user's Sealant id (see `users.ensure`). Defaults to `SEALANT_OWNER_USER_ID`,
   * then `usr_local`.
   */
  readonly ownerUserId?: string;
  /**
   * Override the `fetch` implementation (tests, custom agents, proxies). Every request the client
   * makes goes through it: contract calls, session output streams and resource calls.
   */
  readonly fetch?: typeof fetch;
  /**
   * The trace a call continues, read when each call starts. A call made inside an Effect span
   * that is exported (an exporting tracer's span, or an external span set as the parent)
   * continues it without this; a span of Effect's native tracer is never exported, so it is not
   * continued. Otherwise the SDK calls this and, when it answers nothing,
   * uses the active OpenTelemetry context if `@opentelemetry/api` is registered. With no parent
   * from any of them, requests carry no trace header. Read per call, so one client can serve
   * concurrent requests that belong to different traces.
   */
  readonly traceContext?: () => SealantTraceContext | undefined;
}

/** A W3C trace context the SDK's requests continue. */
export interface SealantTraceContext {
  /** A W3C `traceparent` header value, such as `00-<32 hex trace id>-<16 hex span id>-01`. */
  readonly traceparent: string;
  /** The W3C `tracestate` header value that travels with it, when there is one. */
  readonly tracestate?: string;
}

// ---------------------------------------------------------------------------------------------
// Harnesses
// ---------------------------------------------------------------------------------------------

/** The harnesses with first-class integrations baked into the platform today. */
export type HarnessId = "opencode" | "codex" | "claude-code" | "pi" | "antigravity";

/** A single one-shot command to invoke a harness against a prompt inside the workspace. */
export interface HarnessRunCommand {
  /** The executable to run (e.g. `"opencode"`). */
  readonly executable: string;
  /** Arguments, including the prompt where the harness expects it. */
  readonly args: readonly string[];
}

/**
 * A harness is a thin client value: an identity plus the knowledge of how to invoke it one-shot
 * against a prompt. `opencode()`, `codex()`, `claudeCode()` and `customHarness()` (see `./harness.js`)
 * produce these. Invoke-knowledge starts SDK-side as `buildRunCommand`; it migrates server-side into
 * the platform's harness integration in a later phase so every surface shares one source of truth.
 */
export interface Harness {
  /** Stable id. Built-in harnesses use a `HarnessId`; custom harnesses carry their own string. */
  readonly id: string;
  /** Builds the one-shot invocation for a prompt. */
  readonly buildRunCommand: (prompt: string) => HarnessRunCommand;
  /** Optional install hints for custom harnesses (built-ins are resolved by the platform). */
  readonly install?: {
    readonly packages?: readonly string[];
    readonly command?: string;
  };
  /** Optional launch command for an interactive session (defaults to the executable). */
  readonly launchCommand?: string;
}

// ---------------------------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------------------------

/**
 * Lifecycle status of a workspace.
 *
 * `retained`: its executor ended (or its capture launch failed after it started) with work on
 * its disk not confirmed saved. It is KEPT, not dead: the control plane drains or recovers it
 * with the capture token it was launched with, and the status reads `stopped` or `failed` again
 * only once that ends (saved and removed, discarded, or lost). Keep what the recovery needs — the
 * session's lease and token — while it reads `retained`. `details().captureDrain.retained` says
 * why, and how recovery is going.
 */
export type WorkspaceStatus =
  | "queued"
  | "running"
  | "ready"
  | "failed"
  | "cancelled"
  | "stopped"
  | "retained";

/**
 * A coarse lifecycle event observed while a workspace is being provisioned: `status.<status>` on
 * each status change, and `phase.<name>` when the launch moves to another phase or its image build
 * to another step (`phase` carries it; see {@link WorkspacePhase}).
 */
export interface WorkspaceEvent {
  readonly type: string;
  readonly occurredAt: string;
  readonly message?: string;
  /** The launch phase, on `phase.*` events. */
  readonly phase?: WorkspacePhase;
}

/**
 * Where a workspace that is not ready yet is in its launch:
 *
 *  - `queued`: waiting for a worker to take the launch.
 *  - `image-build`: building (or finding) the workspace image. `imageBuild` says how far the build
 *    has got, when the builder reports it.
 *  - `boot`: the image is ready; the executor is starting and has not answered yet.
 *
 * `ready()` does not count an image build against its readiness bound (see
 * {@link WorkspaceReadyOptions}).
 */
export interface WorkspacePhase {
  readonly name: "queued" | "image-build" | "boot";
  /** ISO-8601: when the phase started, when the control plane says. */
  readonly since?: string;
  readonly imageBuild?: WorkspaceImageBuildProgress;
}

/** How far an image build has got, as its builder reports it. */
export interface WorkspaceImageBuildProgress {
  /** The furthest build step reached (1-based). */
  readonly step?: number;
  /** How many steps the build has. */
  readonly steps?: number;
  /** That step's instruction, shortened (`RUN apt-get update && …`). */
  readonly stepName?: string;
  /** ISO-8601: when the build last wrote output. */
  readonly progressAt: string;
  /** How long the builder lets the build go without output before it fails it as stalled. */
  readonly stallTimeoutMs?: number;
}

/**
 * How long `ready()` waits, by phase. A launch is queued, may build its image, then boots; the
 * image build has its own bound because a first launch on a new image can take many minutes on a
 * slow package mirror and still come up fine.
 */
export interface WorkspaceReadyOptions {
  /**
   * The readiness bound: how long the launch may take OUTSIDE an image build (queued, then booting)
   * before `ready()` gives up with `workspace_ready_timeout`. Default 10 minutes. A control plane
   * that does not report the launch phase counts the whole wait here, image build included.
   */
  readonly readyTimeoutMs?: number;
  /**
   * The image-build bound: how long an image build may take in total before `ready()` gives up
   * with `workspace_image_build_timeout`. Default: none. A build that keeps reporting progress is
   * waited for, up to the control plane's own overall bound (`WORKSPACE_IMAGE_BUILD_MAX_MS`, 45
   * minutes by default); one that stops is failed by the control plane (its stall bound,
   * `workspace_image_build_stalled`), and `ready()` gives up on its own if it sees no new progress
   * for that bound plus five minutes (20 minutes at least). A build that never reports progress (a
   * builder that reports none) is given up on 20 minutes after it started, unless this is set:
   * then this bounds it instead.
   */
  readonly imageBuildTimeoutMs?: number;
}

/** The supported workspace OS families (maps to the blueprint target). */
/** Supported workspace image OS families. `fedora` is the default when `os` is omitted. */
export type WorkspaceOs = "fedora" | "arch" | "nix" | "ubuntu";

/**
 * Connected-account credentials to attach to a workspace at creation time, per provider — so the
 * harness inside the workspace authenticates as the caller's own Claude / Codex / GitHub identity
 * instead of running unauthenticated.
 *
 * For each provider: `true` means "my default account" (the one I chose; see
 * {@link ConnectedAccountsNamespace.setDefault}), and a `string` names a specific connected account. `profile` names a profile slug/id whose bundled per-provider
 * bindings apply first; any explicit `claude`/`codex`/`github` field wins over the profile's binding
 * for that provider.
 *
 * SECURITY: only account **references** (booleans/names/ids) ever cross this surface — token values,
 * `auth.json` contents, and any other secret material never do. The control plane resolves references
 * to encrypted credentials server-side and injects them at launch.
 */
export interface WorkspaceCredentialsOptions {
  /** Profile id whose per-provider account bindings apply first. */
  readonly profile?: string;
  /** `true` for the caller's default Claude account, or a string naming a specific one. */
  readonly claude?: boolean | string;
  /** `true` for the caller's default Codex account, or a string naming a specific one. */
  readonly codex?: boolean | string;
  /** `true` for the caller's default GitHub account, or a string naming a specific one. */
  readonly github?: boolean | string;
  /** `true` for the caller's default Antigravity account, or a string naming a specific one. */
  readonly antigravity?: boolean | string;
  /** Use the default pi account or name a specific pi account. */
  readonly pi?: boolean | string;
  /** Use the default OpenCode account or name a specific OpenCode account. */
  readonly opencode?: boolean | string;
}

/**
 * A workspace sourced from a CALLER-OWNED host directory instead of a fresh clone. The platform
 * mounts `path` as the workspace working directory and treats it as caller-owned: writes persist
 * across workspace stop/restart/expiry, and the path is never reprovisioned or deleted. In strict
 * Docker volume mode this is the canonical absolute path visible inside the application and worker
 * containers, not Docker's private host volume directory. When `path` is a linked Git worktree, the
 * SDK also mounts its shared Git metadata at the absolute path named by the worktree's `.git`
 * pointer. No repository data is copied into workspace-container-owned storage.
 * The install must allowlist the path's root (`SEALANT_MOUNT_ALLOWED_STORE_ROOTS`); paths
 * outside the allowlist are rejected at create. Credentials and dotfiles options compose
 * unchanged. Clone-based workspaces remain the right shape for independent verification.
 */
export interface WorkspaceMountSource {
  readonly kind: "mount";
  /** Absolute, normalized deployment path (no `..` segments); container-visible in volume mode. */
  readonly path: string;
}

/**
 * A STANDBY workspace (sealantd ADR-0014): the caller-owned ROOT directory — a project's
 * worktrees directory — is mounted hidden, and the working directory does not exist until
 * `workspace.bind({ subpath })` points it at one of the root's subdirectories. This is what lets a
 * pool of ready workspaces serve ANY worktree of a project, and lets one workspace be re-pointed.
 * Same allowlist as a mount source. The worktrees' shared git metadata (the bare repository the
 * `.git` files point at) must ride as an explicit extra mount at its own absolute path.
 */
export interface WorkspaceStandbySource {
  readonly kind: "standby";
  /** Absolute, normalized deployment root (no `..` segments); container-visible in volume mode. */
  readonly rootPath: string;
}

/**
 * A CAPTURE workspace (sealantd ADR-0015): the platform mounts nothing and clones nothing. The
 * workspace daemon registers with the session channel at `endpoint` using `token`, fetches the
 * worktree's head plan, materialises it onto the executor's own disk, claims the lease and ships
 * captures back over the channel — so the same session can run on a host that has no path to
 * offer (Cloudflare, a MicroVM) and outlive any one executor. `token` is delivered once, through
 * the secret env channel (`SEALANT_CAPTURE_TOKEN`), never into the blueprint or any read; a
 * capture workspace therefore cannot be restarted in place — create a replacement with a fresh
 * token. `platform` is a hint recorded for placement bookkeeping. The control plane refuses an
 * `endpoint` outside the operator's approved origins (when any are set) and a plain-HTTP endpoint
 * beyond loopback that `transport.plaintext` does not account for.
 */
export interface WorkspaceCaptureSource {
  readonly kind: "capture";
  /** The session channel URL the daemon registers with. */
  readonly endpoint: string;
  /**
   * The worktree whose captures this workspace materialises and extends. Omit for a standby
   * executor launched before its worktree exists: the daemon then takes the worktree from the
   * channel's plan answer, which names the one it is bound to at claim.
   */
  readonly worktreeId?: string;
  /** The session-scoped channel credential. Secret: sealed for the launch, then discarded. */
  readonly token: string;
  /**
   * Absolute executor-local directory whose contents the daemon captures under `harness/` and
   * restores before the harness starts. Configure the harness to write its state there.
   */
  readonly harnessHome?: string;
  readonly platform?: string;
  /**
   * How the executor dials the channel and its object URLs. Omitted, the daemon requires HTTPS
   * with a certificate the public roots verify, and refuses to boot otherwise.
   */
  readonly transport?: WorkspaceCaptureTransport;
  /**
   * Who owns what the daemon's restore writes, for a per-person executor (Mend's ADR 0016).
   * Omitted, everything is restored root's at its recorded mode and the executor keeps
   * no-new-privileges, exactly as before. With a map that names someone, the executor's daemon
   * leaves no-new-privileges unset so every person's `sudo` works. Fixed for the executor's life:
   * the daemon reads it at boot, so a standby's claim (`capture.replan()`) and a recovery restore
   * under the map it booted with (`replan({ expectedOwnerMap })` refuses a mismatch). Refused on
   * Cloudflare, and on Kubernetes under gVisor (`ociRuntime: "runsc"`); under runc a per-person Pod
   * may escalate, so each person's `sudo` works. Refused at launch, with nothing started, on an
   * image whose sealantd does not report `restore.owner_map` (`owner-map-unsupported`) and on one
   * with no probe sealant can read (`owner-map-unverified`). The workspace creator's choice of
   * privilege; only this field sets it.
   */
  readonly ownerMap?: WorkspaceCaptureOwnerMap;
}

/**
 * Who owns what a capture restore writes (sealantd ADR-0015 "Per-person saved directories"),
 * delivered to the daemon as `SEALANT_CAPTURE_OWNER_MAP`:
 *
 * - each person's saved directory, `<harnessHome>/people/<id>/`, is restored owned by their uid and
 *   `gid`, the directory itself `0710`, its `conversations/` group-readable and -writable, the rest
 *   at its recorded mode;
 * - the worktree and its git directory are given to the group: the root owned by `worktreeUid` and
 *   `gid`, setgid, each entry's owner bits copied to the group;
 * - a directory under `people/` whose id is not listed (a removed member's) is restored root's.
 *
 * Checked by the SDK and again by the control plane: `gid` 40000, every uid in 40001–49999, ids
 * that are one directory name (letters, digits, `.`, `_`, `-`; at most 128), no id and no uid twice,
 * at most 256 people. A map with no people restores the worktree to the group and keeps
 * no-new-privileges.
 */
export interface WorkspaceCaptureOwnerMap {
  /** The shared group every person is in: 40000 (Mend's `mend`). */
  readonly gid: number;
  /** The uid of the change's owner, who owns the worktree root and its git directory. */
  readonly worktreeUid: number;
  /** Each current member: their saved directory's name under `people/` and their uid. */
  readonly people: ReadonlyArray<WorkspaceCaptureOwnerMapPerson>;
}

/** One person in a {@link WorkspaceCaptureOwnerMap}. */
export interface WorkspaceCaptureOwnerMapPerson {
  /** The name of their saved directory under `<harnessHome>/people/` (Mend's account id). */
  readonly id: string;
  /** Their Linux uid, 40001–49999. */
  readonly uid: number;
}

/** Transport for a capture source (sealantd ADR-0015 "Transport"). Certificates are public material. */
export interface WorkspaceCaptureTransport {
  /**
   * Your statement that the network between the executor and the channel is private (a VPC, a
   * cluster network, a Docker network), so plain HTTP may be dialled. Never set it for a channel
   * reached over the Internet.
   */
  readonly plaintext?: boolean;
  /** PEM roots the channel's certificate must chain to, in place of the public roots. */
  readonly channelCaPem?: string;
  /** PEM roots presigned object URLs must chain to, in place of the public roots. */
  readonly objectCaPem?: string;
}

/**
 * An ADDITIONAL caller-owned host directory bind-mounted beside the primary source — sibling
 * repositories, reference clones, scratch material the workspace should see without adopting.
 * Read-only by default: extra mounts widen what the workspace can see, not where its work product
 * lands. Same allowlist as mount sources (`SEALANT_MOUNT_ALLOWED_STORE_ROOTS`); the container path
 * must not overlap the working directory. Like the primary mount, the host path is caller-owned —
 * never reprovisioned, never cleaned.
 */
export interface WorkspaceExtraMount {
  /** Absolute, normalized deployment path (no `..` segments); container-visible in volume mode. */
  readonly hostPath: string;
  /** Absolute container path to mount at, outside the working directory (e.g. `/workspace/ref/x`). */
  readonly mountPath: string;
  /** Defaults to `true`. Pass `false` deliberately — writes to extra mounts are unrecorded. */
  readonly readOnly?: boolean;
  /**
   * Bindable (sealantd ADR-0014): `hostPath` is a ROOT mounted hidden, and `mountPath` becomes a
   * symlink `workspace.bind({ mountPath, subpath })` points at one of the root's subdirectories.
   * A sibling repository's worktrees directory, bound to one worktree at first use.
   */
  readonly bindable?: boolean;
}

/** One live binding: `mountPath` points at `<root>/<subpath>`. */
export interface WorkspaceBind {
  readonly mountPath: string;
  readonly subpath: string;
}

export interface WorkspaceBindOptions {
  /** The bindable mount to point; defaults to the working directory (a standby source). */
  readonly mountPath?: string;
  /** Relative path under the mount's root; an empty string unbinds. */
  readonly subpath: string;
}

/** The daemon's capture status after `workspace.capture.flush()` (sealantd ADR-0015). */
export interface WorkspaceCaptureStatus {
  /** The lease epoch the captures were shipped under. */
  readonly epoch: number;
  readonly worktreeId: string;
  /** The head sequence registered on the session channel, once anything has been. */
  readonly headN?: number;
  /** Captures still staged and not yet shipped; zero after a complete flush. */
  readonly pending: number;
  readonly stagedBytes: number;
  readonly uploadedObjects: number;
  readonly uploadedBytes: number;
  readonly registered: number;
  /** The channel fenced this executor: nothing it captures from now on is accepted. */
  readonly fenced: boolean;
  /** The harness is paused (lease lost); see the daemon's lease semantics. */
  readonly paused: boolean;
  readonly lastSnapUnixMs?: number;
  /**
   * Capture classes the registrar refused for the session's byte quota: nothing of these ships
   * until the next epoch or re-plan, whatever `pending` says. Non-empty means work is NOT being
   * saved. Empty when the control plane predates the field.
   */
  readonly refused: readonly ("small" | "bulk")[];
  /** Bytes still to ship; present once the daemon reports it. */
  readonly pendingBytes?: number;
  /** Bulk captures (dependency trees, build output) still pending; present once reported. */
  readonly pendingBulk?: number;
  /**
   * The daemon's account of its last FINAL flush (the executor is ending): true only when it
   * quiesced every process, snapshotted everything and registered it. The only proof the
   * executor's work is saved — `pending === 0` alone is not. Absent until the daemon reports it;
   * read absent as not complete.
   */
  readonly complete?: boolean;
  /**
   * Why the last final flush is not complete, when the daemon says: `not-final`, `in-progress`,
   * `processes-remain`, `sweep-unavailable`, `snapshot-failed`, `unreadable`, `fenced`,
   * `conflict`, `deadline`, `ship-failed`, `pending`, `internal`. A repository's root (`roots`) can
   * also say `unavailable` (nothing captures it, and its disk may hold work) or `not_a_repository`
   * (its path holds something else, which fails no flush).
   */
  readonly incompleteReason?: string;
  /**
   * Paths the last snap of each class could not read, summed over both classes. Never taken as
   * deleted: an automatic snap carries the last captured content forward, a final snap fails.
   */
  readonly unreadable?: number;
  /** Of `unreadable`, the paths whose last captured content was carried forward. */
  readonly carried?: number;
  /**
   * The first unreadable paths (at most 20), virtual: `tree/<path>`, `.git/<path>`,
   * `harness/<path>`; small class first.
   */
  readonly unreadablePaths?: readonly string[];
  /**
   * A capture the registrar refused to register that the executor is working through
   * (`missing-objects` or `unrestorable`). Nothing is dropped: it is rebuilt from disk.
   */
  readonly registerRefused?: string;
  /** That refused capture's chain position. */
  readonly registerRefusedN?: number;
  /** The first keys (at most 20) the registrar named as missing. */
  readonly registerMissing?: readonly string[];
  /** Register refusals the daemon has seen since it started. */
  readonly registerRefusals?: number;
  /** The refused capture waits to be rebuilt from disk; nothing behind it registers first. */
  readonly repairing?: boolean;
  /**
   * A bulk build is in progress: its capture is not queued yet, so `pending` does not count it.
   * The executor's work is not all saved while this is true.
   */
  readonly bulkBuilding?: boolean;
  /**
   * Each captured class's snaps: how many failed since the daemon started, and the last one's
   * error while it fails. A snap that fails stages nothing: what changed since the last capture
   * is on the executor's disk only.
   */
  readonly snaps?: readonly WorkspaceCaptureClassSnaps[];
  /**
   * From `snaps`: the error of the class that has been failing longest. Present means the newest
   * work is NOT being captured, whatever `pending` says.
   */
  readonly lastSnapError?: string;
  /** From `snaps`: when the earliest current run of failed snaps began (Unix ms). */
  readonly snapFailingSinceUnixMs?: number;
  /** From `snaps`: failed snaps of every class since the daemon started. */
  readonly snapsFailed?: number;
  /**
   * Where in the executor's own history this answer was made. Order evidence about one executor
   * by it — never by any clock: a later position is the newer answer. Absent from a daemon (or
   * control plane) that predates it; such answers cannot be ordered by position.
   */
  readonly origin?: WorkspaceCaptureOrigin;
  /**
   * A capture step running past its bound, while one is: the executor's capture is stuck there
   * now. Not a verdict — the step's own limit ends it and the snap fails (`snaps`). Absent while
   * nothing is past its bound, and from a daemon or control plane that predates it.
   */
  readonly overdue?: WorkspaceCaptureOverdue;
  /**
   * The executor booted under an owner map (`source.ownerMap`): its restores give each mapped
   * person's saved directory to them and the worktree to the group. Absent from a control plane
   * that predates it.
   */
  readonly ownerMap?: boolean;
  /**
   * Every root the executor captures, the main one first, when the session holds repositories.
   * `pending`, `pendingBulk`, `pendingBytes` and `stagedBytes` above are then sums over them,
   * `refused`, `bulkBuilding` and `repairing` hold for any of them, and `complete` needs every one.
   * Everything else above is the main root's: a repository whose lease is lost stops no other root,
   * and only its own entry says `fenced`. Absent with a main root alone, and from a daemon or
   * control plane that predates it.
   */
  readonly roots?: readonly WorkspaceCaptureRoot[];
}

/** One capture root of a session that holds repositories (`WorkspaceCaptureStatus.roots`). */
export interface WorkspaceCaptureRoot {
  /** The repository's name; empty for the main root. */
  readonly name: string;
  /** The root, absolute: `/workspace/repo`, `/workspace/repo/<name>` or `/workspace/repos/<name>`. */
  readonly path: string;
  /** The root's own status. */
  readonly status: Omit<WorkspaceCaptureStatus, "roots">;
}

/** A capture step past its bound (`WorkspaceCaptureStatus.overdue`). */
export interface WorkspaceCaptureOverdue {
  /** What is running, outermost first, `›`-separated: `small snap › git cat-file --batch-check`. */
  readonly step: string;
  /** When it started, Unix ms (display only: order evidence by `origin`). */
  readonly startedUnixMs: number;
  /** How long it had been running when the answer was made, ms. */
  readonly runningMs: number;
  /** How long it is expected to take at most, ms. */
  readonly boundMs: number;
}

/**
 * An executor-origin position (sealantd's stamp on every status, FINAL answer and seal): the
 * capture lease epoch, the launch the executor runs as, the daemon boot that answered, how many
 * daemon boots opened its disk (0: unknown), an observation number that only grows within that
 * boot, and the capture head. Of the same epoch, launch and boot, order by `observation`; of the
 * same epoch and launch and different boots whose generations are both above 0 and differ, by
 * (`bootGeneration`, `observation`); anything else cannot be ordered.
 */
export interface WorkspaceCaptureOrigin {
  readonly epoch: number;
  readonly launch: string;
  readonly bootId: string;
  readonly bootGeneration: number;
  readonly observation: number;
  readonly headN?: number;
}

/** One capture class's snaps, as `WorkspaceCaptureStatus.snaps` reports them. */
export interface WorkspaceCaptureClassSnaps {
  readonly class: "small" | "bulk";
  /** Snaps of this class that failed since the daemon started. */
  readonly snapsFailed: number;
  /** The last snap's error, while the last snap failed; absent once one succeeds. */
  readonly lastSnapError?: string;
  /** When the current run of failed snaps began (Unix ms), while the last snap failed. */
  readonly snapFailingSinceUnixMs?: number;
}

/**
 * What the control plane last observed of a capture-sourced workspace's drain (the FINAL flush
 * and queue polling a stop runs before it removes the runtime). `draining`: the queue is still
 * moving. `kept`: nothing will stop the runtime, because its work is not confirmed saved —
 * `detail` says why. `saved`: the daemon confirmed its final flush complete. `gone`: the daemon
 * is silent and the runtime reports the executor ended.
 */
export interface WorkspaceCaptureDrain {
  /**
   * Also `stop-failed` (removing the runtime failed; retried), `stopped` (removed after its
   * drain), `discarded` (the owner discarded the unsaved captures; terminated without a drain).
   */
  readonly state: "draining" | "kept" | "saved" | "gone" | "stop-failed" | "stopped" | "discarded";
  readonly detail?: string;
  /** ISO-8601: when it was observed. */
  readonly observedAt?: string;
  /** ISO-8601: when the control plane starts (or started) the drain ahead of the deadline. */
  readonly preservationStartsAt?: string;
  /** The owner's request to discard the unsaved captures: who asked, and when (ISO-8601). */
  readonly discard?: { readonly requestedBy: string; readonly requestedAt: string };
  /**
   * The executor is RETAINED: kept because its disk holds work not confirmed saved (it ended
   * without a complete final flush, or its launch failed after it started). Recovery is attempted
   * on a backoff; `recoverable` says whether its runtime can restart it on its own disk (Docker)
   * or only report it (Kubernetes, MicroVM). `workspace.recover()` makes an attempt due now.
   */
  readonly retained?: {
    readonly since: string;
    readonly reason: string;
    readonly recoverable: boolean;
    readonly recoveryAttempts: number;
    readonly nextRecoveryAt?: string;
    readonly lastRecoveryError?: string;
  };
  /** The executor this observation is about (`resourceId` is what `completion` names). */
  readonly executor?: {
    readonly runId: string;
    readonly kind: string;
    readonly resourceId: string;
    readonly reference?: string;
    /** The launch identity the create named for this executor (`CreateOptions.launchId`). */
    readonly launchId?: string;
  };
  /** The latest completion attestation the control plane accepted for this executor. */
  readonly completion?: {
    readonly executorId: string;
    readonly epoch: number;
    readonly captureN: number;
    readonly attestedAt: string;
    /** The launch identity the attestation named. */
    readonly launchId?: string;
    /** When the store recorded the seal, when the attestation said. */
    readonly sealedAt?: string;
    /** Where in the executor's own history the seal was made, when the attestation said. */
    readonly origin?: WorkspaceCaptureOrigin;
  };
}

/**
 * The caller's attestation that its capture store holds a SEALED final capture of the workspace's
 * current executor (a FINAL flush that completed and was recorded durably by the store). See
 * `WorkspaceStopOptions.completion`.
 */
export interface WorkspaceCompletionAttestation {
  /** The sealed capture's chain position (`n`). */
  readonly captureN: number;
  /** The capture lease epoch the seal was made under. */
  readonly epoch: number;
  /**
   * The executor the seal names: the runtime's `resourceId` as `workspace.details().runtime`
   * reports it (its `reference`, or the run id, are accepted too).
   */
  readonly executorId: string;
  /**
   * The launch identity the seal names (`final_seal.executor`). Required when the create named a
   * `launchId` — and it must be that one; an attestation naming another launch, or none, is
   * ignored. A seal never transfers to another executor.
   */
  readonly launchId?: string;
  /** When the store recorded the seal (ISO 8601). Kept for display: clocks order nothing. */
  readonly sealedAt?: string;
  /**
   * Where in the executor's own history the seal was made (the `final_seal`'s stamp). The control
   * plane weighs the seal against its own observations of the executor by it: a report that the
   * work is not saved, made at or after the seal, revokes it (review 4 #1). Without it, any such
   * report at or past `captureN` does.
   */
  readonly origin?: WorkspaceCaptureOrigin;
}

/** Options for `workspace.stop()`. */
export interface WorkspaceStopOptions {
  /**
   * End the workspace WITHOUT saving its unsaved captures: no drain, the runtime is terminated
   * at once. The only way to end a capture-sourced workspace the control plane keeps because its
   * work cannot be confirmed saved. Recorded (who, when) and reported on the workspace's capture
   * drain as `discarded`. Owner only; irreversible — what was not saved is lost.
   */
  readonly discardUnsaved?: boolean;
  /**
   * Attest that your capture store holds a sealed final capture of this workspace's current
   * executor. It lets the control plane remove that executor's disk once it has ended even if it
   * never read `complete: true` from it itself (a lost FINAL reply, a daemon that exited before a
   * drain reached it). Accepted only when `executorId` names the current executor and `epoch` is
   * not older than any the executor reported; otherwise ignored (`completion.outcome` on the
   * result says which) and the executor is kept as before. In a session that holds
   * repositories, attest only once your store holds a sealed final capture of EVERY root: each
   * repository seals its own chain, and this names the main worktree's alone. While the control
   * plane's last observation says a repository is not saved, the attestation is ignored.
   */
  readonly completion?: WorkspaceCompletionAttestation;
}

/** What became of a `completion` attestation on `stop()`. */
export interface WorkspaceStopCompletion {
  readonly outcome: "accepted" | "ignored";
  /** Why it was ignored. */
  readonly detail?: string;
}

/**
 * What `workspace.recover()` did: `requested` — the workspace's executor is retained and a
 * recovery attempt is due now (`recoverable` says whether its runtime can restart it on its own
 * disk; if not, it is reported and kept); `not-retained` — nothing is retained, nothing was done.
 */
export interface WorkspaceRecoverResult {
  readonly state: "requested" | "not-retained";
  readonly recoverable?: boolean;
  /**
   * The retained executor's control scope (`WorkspaceRuntimeInfo.controlScope`), when its runtime
   * has one. A recovery boot dials only `capture.sock` there (no session channel): bind that, and
   * no `session.sock`, for the recovery.
   */
  readonly controlScope?: string;
}

/**
 * What `workspace.stop()` observed — never more than was observed:
 *
 *  - `stopped`: the runtime is gone.
 *  - `requested`: the control plane accepted the stop, and the runtime is still up; nothing more
 *    has been observed yet. The stop continues on the server.
 *  - `draining`: the control plane is draining the workspace's unsaved captures (capture-sourced
 *    workspaces only) and the queue is still moving; the runtime is removed once the daemon
 *    confirms them saved.
 *  - `kept`: the control plane will NOT remove the runtime: its work is not confirmed saved
 *    (`drain.detail` says why). The workspace keeps running until it is — or, its executor having
 *    ended, it is retained (status `retained`) and recovered.
 *
 * `drain` is the control plane's last observation; `capture` is the daemon's queue as read now,
 * when it answers. Call `stop()` again to check (it is idempotent), or follow `status()`.
 */
export type WorkspaceStopResult = (
  | { readonly state: "stopped" }
  | {
      readonly state: "requested";
      readonly drain?: WorkspaceCaptureDrain;
      readonly capture?: WorkspaceCaptureStatus;
    }
  | {
      readonly state: "draining" | "kept";
      readonly drain: WorkspaceCaptureDrain;
      readonly capture?: WorkspaceCaptureStatus;
    }
) & {
  /** What became of `options.completion`, when one was sent. */
  readonly completion?: WorkspaceStopCompletion;
};

/** The daemon's answer to `workspace.capture.replan()` (sealantd 0.15 `capture.replan`). */
export interface WorkspaceCaptureReplanned {
  /** The worktree the session channel's plan answered; the executor captures under it from now on. */
  readonly worktreeId: string;
  /** The lease epoch the plan answered. */
  readonly epoch: number;
  /** The head sequence the plan carried, once the worktree has one. */
  readonly headN?: number;
  /** The head capture the plan carried, once the worktree has one. */
  readonly headCaptureId?: string;
  /** What the delta materialise wrote: files whose bytes, mode or links differed from disk. */
  readonly filesWritten: number;
  readonly bytesWritten: number;
  /** What it left alone: files already matching the plan on disk. */
  readonly filesSkipped: number;
  readonly bytesSkipped: number;
  /** Files, symlinks and emptied directories the plan dropped, swept from the tree. */
  readonly removed: number;
  /** The plan named the worktree and epoch already in force; nothing moved. */
  readonly unchanged: boolean;
  /**
   * The claimed executor's control scope (`WorkspaceRuntimeInfo.controlScope`), when its runtime
   * has one: where a caller claiming a standby serves its `capture.sock` and `session.sock`.
   */
  readonly controlScope?: string;
  /**
   * What the re-plan did with each repository the plan names, and each it no longer does. The
   * fields above are the main root's. One that failed fails neither the re-plan nor another root, so
   * read each `outcome`. Absent when there is none, and from a daemon or control plane that predates
   * it.
   */
  readonly repositories?: readonly WorkspaceCaptureRepositoryReplanned[];
}

/** One repository's part of `workspace.capture.replan()`. */
export interface WorkspaceCaptureRepositoryReplanned {
  readonly name: string;
  /** The root, absolute. */
  readonly path: string;
  readonly worktreeId: string;
  /** The lease epoch the plan names for it. */
  readonly epoch: number;
  /**
   * - `unchanged`: captured already, as the plan says.
   * - `materialised`: its head was restored.
   * - `adopted`: the repository found at its path was kept, and a checkpoint of it staged.
   * - `resumed`: its own staging on this disk continues its chain.
   * - `stopped`: the plan no longer names it; its directory was left.
   * - `failed`: see `errorCode`.
   * - `unknown`: a newer daemon said something the control plane cannot name.
   */
  readonly outcome:
    | "unchanged"
    | "materialised"
    | "adopted"
    | "resumed"
    | "stopped"
    | "failed"
    | "unknown";
  /** The capture it stands on: the head restored, or the checkpoint an adopt staged. */
  readonly headN?: number;
  readonly headCaptureId?: string;
  /**
   * Why it `failed`: `not_a_repository` (the path holds something else), `invalid_repository` (the
   * plan names a path the daemon does not capture), `store_unfit`, `restore_failed` or
   * `snapshot_failed` (an adopted repository is captured, but its checkpoint could not be taken yet).
   */
  readonly errorCode?: string;
  /** The error in words. */
  readonly error?: string;
}

/** Options for `workspace.capture.flush()`: which flush the daemon runs, and its bounds. */
export interface WorkspaceCaptureFlushOptions {
  /**
   * `final`: the executor is ending. The daemon stops its managed processes, snapshots both
   * capture classes, ships, reports `complete`, and refuses new work from then on. `suspend`
   * (the default): a checkpoint; the executor keeps running.
   */
  readonly kind?: "final" | "suspend";
  /**
   * How long the daemon may take before it answers, in milliseconds (a positive integer). A final
   * flush past its deadline answers `complete: false` and keeps shipping in the daemon, so later
   * `status()` reads and repeated final flushes converge. Absent: the daemon's default.
   */
  readonly deadlineMs?: number;
  /**
   * Final only: how long managed processes get between SIGTERM and SIGKILL, in milliseconds (a
   * positive integer), counted inside `deadlineMs`. Absent: the daemon's default.
   */
  readonly graceMs?: number;
}

/** Capture operations of a capture-sourced workspace. */
export interface WorkspaceCapture {
  /**
   * Capture, then ship and register everything staged. Synchronous: resolves once the daemon has
   * flushed, bounded by `options.deadlineMs`. Pass `{ kind: "final" }` before letting the
   * executor go away, and gate its retirement on `complete === true`. Refused on workspaces that
   * are not capture-sourced.
   */
  flush(options?: WorkspaceCaptureFlushOptions): Promise<WorkspaceCaptureStatus>;
  /**
   * The daemon's capture queue as it stands, nothing flushed: `pending` captures not yet saved,
   * `headN` / `registered` what the session channel holds, `refused` what the quota turned away.
   * What a drain polls to show `saving · N left`. Refused on workspaces that are not
   * capture-sourced, and when no runtime answers.
   */
  status(): Promise<WorkspaceCaptureStatus>;
  /**
   * Re-plan: the daemon asks the session channel for its plan again with no worktree named,
   * delta-materialises the answer over what is on disk, and captures under the answered worktree
   * and epoch from then on (the fence lifts, foreign queue entries drop). The claim hook for a
   * standby executor, and how a repository added to a running session is brought in: files newer
   * than the last registered capture are kept. Synchronous and idempotent (`unchanged: true`). Refused on workspaces that
   * are not capture-sourced.
   */
  replan(options?: WorkspaceCaptureReplanOptions): Promise<WorkspaceCaptureReplanned>;
}

/** Options of `workspace.capture.replan()`. */
export interface WorkspaceCaptureReplanOptions {
  /**
   * The owner map this claim needs, or `null` for none. The daemon reads its map only at boot,
   * so a claimed standby restores under the map it was launched with: given, and different from
   * that map (a standby launched with none included), the claim is refused (`409`,
   * `owner-map-mismatch`) before the daemon is reached. Omitted, nothing is compared.
   */
  readonly expectedOwnerMap?: WorkspaceCaptureOwnerMap | null;
}

/** How a dotfiles tree is applied inside the workspace. */
export type WorkspaceDotfilesManager = "auto" | "chezmoi" | "stow" | "copy";

/**
 * A dotfiles repository the platform clones and applies before the workspace accepts work. Public
 * or GitHub-App-reachable repos work as-is; for a repo only the caller's own ssh identity can
 * reach, resolve it host-side and send the checkout as an archive instead (see
 * `WorkspaceDotfilesArchive`).
 */
export interface WorkspaceDotfilesRepository {
  /** Clone URL (or `"github.com/acme/dotfiles"` shorthand). */
  readonly url: string;
  /** Git ref. Omitted = the remote's default branch — never assumed to be `main`. */
  readonly ref?: string;
  /** Defaults to `"auto"`: chezmoi/stow layouts are detected, everything else is copied. */
  readonly manager?: WorkspaceDotfilesManager;
  /** Run the repo's bootstrap command after applying (skipped when absent). Defaults to true. */
  readonly bootstrap?: boolean;
  /** Bootstrap command, relative to the checkout. Defaults to `./install.sh`. */
  readonly bootstrapCommand?: string;
}

/**
 * A caller-resolved dotfiles tree: a gzipped tar the daemon extracts and applies at boot through
 * the same manager dispatch as a cloned repo. This is the shape for dotfiles resolved host-side —
 * a checkout cloned with the caller's own ssh identity, or a scanned selection of home files —
 * so no URL or credential ever has to reach the workspace. Max 4 archives, ~4MB decoded each.
 */
export interface WorkspaceDotfilesArchive {
  /** base64 of a `.tar.gz` whose contents apply relative to the target. */
  readonly data: string;
  /** Defaults to `"auto"`. Scanned home files usually want `"copy"`. */
  readonly manager?: WorkspaceDotfilesManager;
  /** Where the tree lands: `"home"` (default) or `"config"` (`$HOME/.config`, copy manager only). */
  readonly target?: "home" | "config";
  /** Run `./install.sh` (or `bootstrapCommand`) after applying when present. Defaults to true. */
  readonly bootstrap?: boolean;
  readonly bootstrapCommand?: string;
}

/**
 * Dotfiles for the workspace: a repository the platform clones, caller-resolved archives, or both
 * (the repository applies first, archives after — in order — so local selections override repo
 * files). Applied before the workspace reports ready; a failing apply fails the launch loudly.
 * Not supported with `baseImage` (custom bases guarantee only a POSIX shell).
 */
export interface WorkspaceDotfilesOptions {
  readonly repository?: WorkspaceDotfilesRepository;
  readonly archives?: readonly WorkspaceDotfilesArchive[];
}

/** Runtime-managed services attached only to this workspace. */
export interface WorkspaceServicesOptions {
  /**
   * Give the workspace a Docker client connected to its own disposable daemon. The platform never
   * mounts the host Docker socket.
   */
  readonly docker?: boolean;
}

/** The workspace's network. */
export interface WorkspaceNetworkOptions {
  /**
   * Let the workspace reach the cloud instance metadata address (169.254.169.254, and AWS's IPv6
   * fd00:ec2::254). Off by default: on a cloud host that address hands out the instance's own
   * credentials, so the Docker runtime refuses a connection to it at once, from the workspace and
   * from its Docker service, and gives the workspace no raw sockets to get past that. The refusal
   * is in place before the workspace is reported ready; steps it runs at boot on its own may start
   * slightly earlier. Set it only for a workspace that genuinely needs the instance's metadata. A gVisor (`runsc`) workspace cannot be guarded
   * and launches only with this set. A control plane older than this option rejects it.
   */
  readonly cloudMetadata?: boolean;
}

/** One cluster env source: a Kubernetes object whose keys become workspace environment. */
export interface WorkspaceEnvFromSource {
  readonly kind: "secret" | "configmap";
  /** Kubernetes object name (DNS-1123 subdomain) in the platform's workspaces namespace. */
  readonly name: string;
}

export interface CreateOptions {
  /**
   * Require this runtime for the new workspace. Omitted, use the deployment's default.
   * An unavailable runtime is refused; it never falls back to another runtime. Boat still
   * requires the deployment's operator admission and supported source/image settings.
   */
  readonly runtime?: WorkspaceRuntimeInfo["kind"];
  /** Reuse images within this existing resource domain, subject to current owner membership. */
  readonly imageScopeId?: string;
  /**
   * Source git repository to build the workspace around (e.g. `"github.com/acme/billing-service"`).
   * Exactly one of `repository` or `source` must be provided.
   */
  readonly repository?: string;
  /**
   * Alternative to `repository`: source the workspace from a caller-owned mount, a standby root,
   * or a capture channel (see each source type).
   */
  readonly source?: WorkspaceMountSource | WorkspaceStandbySource | WorkspaceCaptureSource;
  /** Additional read-only-by-default mounts beside the primary source (see `WorkspaceExtraMount`). */
  readonly mounts?: readonly WorkspaceExtraMount[];
  /** The harness to run inside the workspace. */
  readonly harness: Harness;
  /** Git ref to check out (defaults to the repository's default branch; `repository` only). */
  readonly ref?: string;
  /** Human-friendly name for the workspace. */
  readonly name?: string;
  /** OS family for the workspace image. Mutually exclusive with `baseImage`. */
  readonly os?: WorkspaceOs;
  /**
   * Build the workspace image FROM this arbitrary OCI image reference instead of a managed OS
   * family (e.g. `"node:22-bookworm"`). Distro package installs are skipped; the build overlays
   * only the sealantd supervisor, the harness CLIs (npm), and a static socat relay. See "Custom
   * base images" in the SDK README for the base-image contract. Mutually exclusive with `os`;
   * `packages` install through the base's own package manager (apt/apk/dnf/pacman) and fail the
   * build readable when it has none.
   */
  readonly baseImage?: string;
  /** Extra OS packages to install in the workspace. */
  readonly packages?: readonly string[];
  /**
   * Login shell for the workspace user (`"bash"` default). The shell package is installed and the
   * login shell switched, so dotfiles like `.zshrc` actually take effect. Managed OS families
   * only — custom bases guarantee just a POSIX shell.
   */
  readonly shell?: "bash" | "zsh" | "fish";
  /** Dotfiles applied before the workspace accepts work (see `WorkspaceDotfilesOptions`). */
  readonly dotfiles?: WorkspaceDotfilesOptions;
  /**
   * Ordinary (non-secret) environment variables set on the workspace container and inherited by
   * every process the platform starts inside it — the harness, later shells, exec'd commands, and
   * their descendants. Validated client-side against the public policy re-exported from this
   * package (`parseWorkspaceEnv`): names are `[A-Za-z_][A-Za-z0-9_]*`, platform-owned and
   * secret-looking names are rejected loudly (the workspace runtime filters names containing
   * `TOKEN`/`SECRET`/`PASSWORD`/`PASSWD`/`CREDENTIAL`/`APIKEY`, ending in `_KEY`, or exactly
   * `KEY` — a value under such a name would silently never arrive). Not for secrets: values are
   * persisted verbatim in the durable workspace spec and returned by workspace-details APIs; use
   * `credentials` for connected-account material. The map is fixed at creation — a live workspace
   * is never mutated, and a platform-side restart reuses the stored spec. Containers started
   * INSIDE the workspace by Docker Compose or `docker run` receive only what the Compose file or
   * command explicitly passes. Docker runtime only.
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * SECRET environment variables for the workspace — API keys, database URLs with passwords,
   * anything a dev server needs that must not be persisted or echoed. Same grammar and size
   * bounds as `env`, validated client-side by `parseWorkspaceSecretEnv`; secret-shaped names are
   * exactly what belongs here, while platform-owned names and connected-account names
   * (`GITHUB_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`) stay reserved. Delivered through the transient
   * secret channel: encrypted at rest on the build job until launch, handed to the workspace
   * daemon as a boot file that is removed once the workspace is ready, never written to the
   * blueprint, the attempt snapshot, `docker inspect`, or any read API — and every value is
   * masked in captured process output. Inherited by every process the platform starts in the
   * workspace, winning over `env` and container env for the same name. Fixed at creation; a
   * platform-side RESTART of the workspace runs without secret env (create a new workspace
   * instead). Docker runtime only.
   */
  readonly secretEnv?: Readonly<Record<string, string>>;
  /**
   * Cluster env sources — Kubernetes runtimes only. Each entry names one Kubernetes `Secret` or
   * `ConfigMap` in the platform's workspaces namespace whose KEYS become workspace environment,
   * resolved by the platform worker at workspace creation (a launch keeps its snapshot across
   * container restarts; rotation reaches only later launches). Ordered, last wins across kinds.
   * Only objects the operator opted in with the `sealant.sh/workspace-env: "true"` label
   * resolve; platform-managed objects are refused unconditionally. Explicit `env` / `secretEnv`
   * and platform-owned names always win over bound keys; bound Secret values ride the transient
   * secret channel and are masked in captured output. On a deployment whose workspaces do not
   * run on Kubernetes, create is refused synchronously with the stable error code
   * `runtime-env-references-unsupported` — no workspace is created.
   */
  readonly envFrom?: readonly WorkspaceEnvFromSource[];
  /**
   * Kubernetes-runtime-only settings. `serviceAccountName` is an explicit TRUST GRANT: the
   * workspace Pod runs under it, and with IRSA / Workload Identity the session agent holds that
   * role's full permissions for the whole session — bind a least-privilege role intended for
   * untrusted code. Honored only against the install's allowlist
   * (`SEALANT_K8S_ALLOWED_WORKSPACE_SERVICE_ACCOUNTS`); other names fail the launch readable.
   * The Kubernetes API token is never automounted regardless. Non-Kubernetes deployments refuse
   * at create time with `runtime-env-references-unsupported`.
   */
  readonly kubernetes?: {
    readonly serviceAccountName?: string;
  };
  /** Runtime-managed services that need more than installing an OS package. */
  readonly services?: WorkspaceServicesOptions;
  /** The workspace's network (see `WorkspaceNetworkOptions`). */
  readonly network?: WorkspaceNetworkOptions;
  /**
   * What the workspace may reach on the network, kept for its life, restarts included.
   * `standard` is the public internet without private, metadata and host addresses; `restricted`
   * is only the hosts, mirrors and resources the policy lists. Change it later with
   * `workspace.applyNetworkPolicy()`.
   *
   * A runtime that cannot enforce the policy refuses the create (`422`,
   * `runtime-requirement-unsupported`); a workspace never runs with less than it asked for.
   * `workspaces.runtimes()` says what each runtime enforces (`networkPolicy`). Docker runs a
   * `restricted` workspace behind an egress proxy of its own. `restricted` together with
   * `services.docker` needs `runtime: "host-vm"`, and `requireVmIsolation` needs a runtime that
   * gives each workspace its own VM (`host-vm`, Boat, MicroVM).
   *
   * Checked here with the rules the control plane applies (`networkPolicyProblems`): a policy
   * that breaks one rejects with code `invalid_network_policy` before any request is sent.
   */
  readonly networkPolicy?: NetworkPolicy;
  /**
   * Secrets the workspace uses without ever holding them. The workspace reads only the
   * secret's `placeholder`, from the environment variable `name`; when it sends that placeholder
   * in `headerName` over HTTPS to one of `bindHosts`, its egress proxy puts the real value in its
   * place. Any other request carries the placeholder, which is worthless anywhere else.
   *
   * Each secret's value goes in `brokeredSecretValues` under its `secretRef`. A workspace with
   * any brokered secret runs behind its own egress proxy, whatever its policy's mode; a runtime
   * that cannot run one refuses the create. `name` may not also be set in `env`. Checked here with
   * the control plane's rules (`brokeredSecretsProblems`): a framing or routing header (`Host`,
   * `Content-Length`, `Proxy-Authorization`…), a wildcard or an address as a bind host, or a
   * repeated id, name or placeholder rejects with code `invalid_network_policy` before any request
   * is sent.
   */
  readonly brokeredSecrets?: readonly BrokeredSecret[];
  /**
   * The values of `brokeredSecrets`, keyed by each secret's `secretRef`: one for every secret,
   * and none for a secret not listed. Each is sealed when the control plane receives it and handed
   * only to the workspace's egress proxy, again after every restart. It is never written to the
   * workspace's spec or environment, and no read returns it. A value is one HTTP header value:
   * not empty, no line breaks, at most 16 KiB.
   */
  readonly brokeredSecretValues?: Readonly<Record<string, string>>;
  /**
   * `"none"`: your promise that this workspace will never be linked to project resources
   * (`scope.workspaces.link()`), made at create and kept for the workspace's life, restarts
   * included. Set it for a workspace whose worktree binds no resource. Omitted, the workspace may
   * be linked, as before the option existed, on every runtime.
   *
   * What it changes depends on the runtime:
   *
   * - **Boat** builds a workspace's way to reach resources when it launches: a gateway on the
   *   control plane's Docker host, a tunnel to it and a resolver in the VM. With `"none"` none of
   *   that is built, the workspace is ready sooner, and a Boat deployment that has no resource
   *   gateway at all can run it. Linking such a workspace later rejects with a `SealantApiError`
   *   whose `code` is `ResourceWorkspaceWithoutResourcesError` and `reason` is
   *   `workspace-without-resources`; nothing is linked and the running workspace is
   *   unchanged. To give it resources, create the workspace again without the option and link that
   *   one: it reaches them from its next start.
   * - **Docker and Kubernetes** attach resources to a running workspace, so they do not enforce
   *   the option: linking a workspace created with it works as it does without.
   *
   * A Boat deployment with no resource gateway refuses a Boat workspace created WITHOUT the
   * option before it is built: `ready()` rejects with code `gateway-unavailable`. A control plane
   * older than the option rejects the create (400): its spec is strict.
   */
  readonly resources?: "none";
  /**
   * The stored Boat account (`sealant.boatAccounts.create()`) whose VMs this workspace runs in and
   * is billed to. Only for a workspace on the Boat runtime (`runtime: "boat"`, or a control plane
   * whose default runtime is Boat). Kept for the workspace's life: every run of it, restarts
   * included, stays in that account and uses its key. Omitted, the workspace runs in the
   * control plane's default Boat account.
   *
   * An unknown or removed account rejects the create with a `SealantApiError` (404), one being
   * removed with a 409, and naming one for a workspace not on Boat with a 400.
   */
  readonly boatAccountId?: string;
  /**
   * Paired personal compute node id (`Nodes.list()`) to launch this workspace on via the
   * `"paired-node"` runtime (ADR 0030). The node must belong to the acting owner; naming a missing,
   * revoked, or another owner's node is refused with 404.
   */
  readonly nodeId?: string;
  /**
   * Optional local runtime preference on the paired compute node (`"docker"` or `"host-vm"`).
   * Requesting `"host-vm"` on a node without `host-vm` support fails closed with 422.
   */
  readonly nodeRuntime?: "docker" | "host-vm";
  /**
   * Organization id authorizing access to an `"organization"`-scoped paired compute node.
   * Ignored for `"personal"` nodes, which always enforce strict single-owner isolation.
   */
  readonly nodeOrganizationId?: string;
  /**
   * Connect the executor to the channels you serve in its control scope (`controlScope`), on
   * Docker. A `host-vm` executor always relays both (vsock 1025 to `capture.sock`, 1027 to
   * `session.sock`) and needs neither.
   *
   * - `capture`: sealantd sends its captures and presigned object requests to
   *   `/run/sealant/capture.sock` (`SEALANT_CAPTURE_DIAL`, which sealant sets: a caller's
   *   `SEALANT_*` env is refused) instead of over the network, so a workspace behind its egress
   *   proxy still reaches your capture store.
   * - `session`: the workspace's processes, not only root, can reach `/run/sealant/session.sock`.
   *   `/run/sealant` is made searchable but not listable (0711); `control.sock` stays sealantd's
   *   alone (0600).
   *
   * Kept for the workspace's life (a restart reads the same spec). Refused on a runtime with no
   * control scope: Kubernetes, Boat, MicroVM, Cloudflare, and Docker without
   * `WORKSPACE_CONTROL_SOCKET_HOST_DIR`. A control plane older than the option rejects the create
   * (400): its spec is strict.
   */
  readonly executorSockets?: { readonly capture?: boolean; readonly session?: boolean };
  /** When true (default), resolve only once the workspace runtime is live. */
  readonly wait?: boolean;
  /**
   * `ready()`'s readiness bound for this handle, image build excluded (see
   * {@link WorkspaceReadyOptions.readyTimeoutMs}). Default 10 minutes.
   */
  readonly readyTimeoutMs?: number;
  /**
   * `ready()`'s image-build bound for this handle (see
   * {@link WorkspaceReadyOptions.imageBuildTimeoutMs}). Default: none; a stalled build fails.
   */
  readonly imageBuildTimeoutMs?: number;
  /** Observe provisioning events as they happen. */
  readonly onEvent?: (event: WorkspaceEvent) => void;
  /** Connected-account credentials to attach to the workspace (see `WorkspaceCredentialsOptions`). */
  readonly credentials?: WorkspaceCredentialsOptions;
  /**
   * Write the launch's logins into this home instead of `$HOME` and the environment: Claude and
   * Codex as their credential files, GitHub as `<home>/.config/gh/hosts.yml` (no `GITHUB_TOKEN`
   * or `GH_TOKEN`), every file owned by `uid`:`gid`, mode 0600. The home may not exist yet (a
   * per-person user is made after the launch): the launch makes it, owned by `uid`:`gid`, mode
   * 0700. The home is then held for the workspace's owner, as `workspace.credentials.put` would
   * hold it, and kept refreshed. Absolute, normalised, never under `/workspace`. No extra call:
   * the logins are written by the launch itself.
   */
  readonly credentialsHome?: WorkspaceCredentialsHomeOptions;
  /**
   * The SSH gateway runs this workspace's SSH sessions (VS Code Remote-SSH, an `ssh` shell or
   * command) as its owner's own Linux user: the uid of `credentialsHome`, which this requires
   * (40001–49999, never root). No caller names the user. It need not exist yet; until it does, a
   * session is refused, never run as root. `workspace.sshAsRoot()` sets it back to root. Absent:
   * root. Sent only to a control plane that reports `features().workspaceSshUser`; with another,
   * `create` rejects (`ssh-user-unsupported`) and nothing is created.
   */
  readonly sshAsOwner?: boolean;
  /**
   * Time-to-live for the workspace, e.g. `"90m"`, `"2h"` (also `"45s"`, `"1d"`). Once it elapses
   * the platform stops the workspace and removes its container. Omitted = the server default TTL
   * (if the install configures one).
   */
  readonly ttl?: string;
  /**
   * Makes `create()` idempotent for this client's owner: a repeated create with the same key
   * returns the workspace the first one made (`workspace.launch?.replayed` is `true`) instead of
   * creating another. A caller that lost a create's answer (a crash, a timeout) repeats it, or
   * finds the workspace with `workspaces.findByIdempotencyKey(key)`. `workspaces.createState(key)`
   * says what became of the create (`pending`, `found`, `cancelled`, `none`), and
   * `workspaces.cancelCreate(key)` makes sure a create with the key never launches — a delayed
   * original request included.
   */
  readonly idempotencyKey?: string;
  /**
   * Your immutable identity for the ONE executor this create launches, minted before create (an
   * idempotency key, unique per launch attempt, serves). Recorded with the launch and reported as
   * `runtime.launchId`; a `stop({ completion })` about this executor must name it.
   */
  readonly launchId?: string;
  /**
   * The control scope of the ONE executor this create launches: the subdirectory of the
   * deployment's control root (Mend's `mend-control` volume) it mounts at `/run/sealant`. Name it
   * to bind your `capture.sock` and `session.sock` in `<control root>/<controlScope>/` BEFORE the
   * create, and so before sealantd dials them: launch and recovery never remove or replace them.
   * Serve them as root or as a member of the control directory's group, since sealant sets the
   * directory's owner and mode.
   *
   * One path segment: up to 128 lowercase letters, digits, `_`, `.` and `-`, starting with a letter
   * or digit, and never starting with `sealant` (sealant's own directories there do). Unique for
   * all time on the control plane: a create naming a scope any executor has held rejects with a
   * `SealantApiError` (409, `reason` `control-scope-taken`); first come, first served, so mint it
   * unguessable, from the launch id. The executor's recovery keeps it; a restart is a new
   * executor, in its container name's scope. Refused on a runtime with no control scope (see
   * `executorSockets`).
   *
   * Omitted, the scope is the executor's container name. Either way it is reported as
   * `runtime.controlScope` once the executor exists, on `workspace.launch`, `details()`,
   * `capture.replan()` (a standby claim) and `recover()`.
   */
  readonly controlScope?: string;
}

/**
 * What became of an idempotent create, by its key:
 *
 *  - `pending`: a create with the key started and has not committed (in flight, or it died first).
 *    Repeat the create to finish it, or `cancelCreate` to make sure it never launches.
 *  - `found`: it committed; `workspaceId` / `runId` / `launchId` name what it made.
 *  - `cancelled`: the key was cancelled; no create with it launches.
 *  - `none`: no create with the key has reached the control plane — as of now only; a delayed
 *    request can still arrive. `cancelCreate` is the answer that stays true.
 */
export interface WorkspaceCreateState {
  readonly idempotencyKey: string;
  readonly state: "pending" | "found" | "cancelled" | "none";
  readonly workspaceId?: string;
  readonly runId?: string;
  readonly launchId?: string;
}

/**
 * The executor a workspace runs on, as the control plane recorded it. `resourceId` is the id to
 * record at launch and to name in `stop({ completion })`.
 */
export interface WorkspaceRuntimeInfo {
  /**
   * Recorded runtime family. Boat records remain readable while execution is unavailable.
   * `host-vm`: each workspace in its own microVM on the deployment's Linux KVM host.
   */
  readonly kind:
    | "docker"
    | "k8s"
    | "k3s"
    | "cloudflare"
    | "microvm"
    | "boat"
    | "host-vm"
    | "paired-node";
  /** The executor's id on its runtime: the container id, the Pod name, the MicroVM id. */
  readonly resourceId: string;
  /** The runtime's name for it (container name, Pod name, MicroVM id). */
  readonly reference: string;
  /** `retained`: kept with its disk for recovery (see `WorkspaceStatus`). */
  readonly status: "pending" | "running" | "ready" | "failed" | "stopped" | "retained";
  /** The run (launch attempt) the executor belongs to, when the control plane reports it. */
  readonly runId?: string;
  /** The launch identity the create named for this executor (`CreateOptions.launchId`). */
  readonly launchId?: string;
  /**
   * The executor's control scope: the subdirectory of the deployment's control root it mounts at
   * `/run/sealant`, where you serve its `capture.sock` and `session.sock`. The create's
   * `controlScope`, else its container name. Absent on a runtime with no control scope, and from
   * control planes before it.
   */
  readonly controlScope?: string;
  /** ISO-8601 instant the runtime ends it on its own; `null` where there is no such cap. */
  readonly deadline: string | null;
}

/** What a handle knows of the launch that made it (`workspaces.create()`). */
export interface WorkspaceLaunch {
  /** The launch attempt the create started (a replayed create: the workspace's latest). */
  readonly runId?: string;
  /**
   * The executor: known on a replayed create when one exists, and filled in when `ready()`
   * resolves (the executor that became ready).
   */
  readonly runtime?: WorkspaceRuntimeInfo;
  /** An earlier create with the same `idempotencyKey` made this workspace. */
  readonly replayed: boolean;
  /** The launch identity the create named. */
  readonly launchId?: string;
  /** The control scope the create named (`CreateOptions.controlScope`). */
  readonly controlScope?: string;
  /** The image the executor booted, with its per-person capability; filled in by `ready()`. */
  readonly image?: WorkspaceImage;
  readonly publication?: WorkspacePublication;
  /** Whether its processes can be started as a user (`processUser()`); filled in by `ready()`. */
  readonly processUser?: WorkspaceProcessUserCapability;
}

export interface ListOptions {
  readonly status?: WorkspaceStatus;
  readonly limit?: number;
}

/** Options for a deterministic `workspace.exec()`. */
export interface WorkspaceExecOptions {
  /** Working directory inside the workspace (defaults to the repository root). */
  readonly cwd?: string;
  /**
   * Run the process as this Linux user: a user name of the image's passwd, or a numeric uid. The
   * workspace's sealantd starts it as that passwd entry: its uid, gid, supplementary groups and
   * `HOME`, `USER`, `LOGNAME` and `SHELL`, umask 0002, a private `TMPDIR` and `XDG_RUNTIME_DIR`,
   * the image's person environment, and none of the daemon's logins. Only a person Mend made (a uid
   * in 40001–49999 whose primary group is `mend`, never root), on a workspace whose sealantd
   * reports `exec.user` (`workspace.processUser()`). Never run as anyone else in its place: the
   * SDK sends it only to a control plane that reports the feature (`features().processUserRoutes`, read
   * once per client) and rejects with code `user-unsupported` otherwise; the control plane refuses
   * any other user or workspace with `WorkspaceConflictError` / `SessionConflictError`, body code
   * `user-unsupported`, its message saying why (the workspace's sealantd does not run processes as
   * another user, the user is not in range, or it does not exist yet). Nothing is started either
   * way. The workspace's sealantd checks the passwd entry again and starts the process only as one
   * of its owner map's people or a person in Mend's reserved range (a uid in 40001–49999 whose
   * primary group is 40000); root and anyone outside the range are refused. The run records the
   * user (`user` on the run), never more of the process.
   */
  readonly user?: string;
}

/**
 * The settled result of a deterministic `workspace.exec()`. The exit code is a check DATUM — a
 * nonzero exit resolves normally (that's the point: `base fails` is a recorded fact, not an error).
 * `exec()` rejects only when the execution machinery itself broke, i.e. when the exit code cannot
 * be trusted.
 */
export interface WorkspaceExecResult {
  /** Exit code of the executed command. */
  readonly exitCode: number;
  /** Everything the command wrote to stdout, decoded as UTF-8. */
  readonly stdout: string;
  /** Everything the command wrote to stderr, decoded as UTF-8. */
  readonly stderr: string;
  /** The run this exec was recorded as — its `record` is the durable, replayable evidence. */
  readonly run: Run;
}

/**
 * The settled result of `workspace.execSync()`: the command ran in the request, and its output is
 * bounded (64 KiB of each stream). The exit code is a datum, as for `exec()`.
 */
export interface WorkspaceExecSyncResult {
  /** Exit code of the command; `null` when its exit was not seen (the run says why). */
  readonly exitCode: number | null;
  /** The first 64 KiB of its stdout, decoded as UTF-8. */
  readonly stdout: string;
  /** The first 64 KiB of its stderr, decoded as UTF-8. */
  readonly stderr: string;
  /** Some output is not here: past the bound, or held back; `run.record` has all of it. */
  readonly truncated: boolean;
  /** The run this exec was recorded as. */
  readonly run: Run;
}

/** A live, disposable development environment around a real repository. */
export interface Workspace {
  readonly id: string;
  readonly name: string;
  /** Current lifecycle status. */
  status(): Promise<WorkspaceStatus>;
  /**
   * When the runtime itself ends this workspace's executor, whatever anyone asks: an ISO-8601
   * instant (a Lambda MicroVM's maximum duration from its start), or `null` where the runtime
   * imposes no lifetime (Docker, Kubernetes) or no runtime is launched yet. Work that exists only
   * on the executor — a capture-sourced workspace's unsaved captures — must be drained before it.
   */
  runtimeDeadline(): Promise<string | null>;
  /**
   * The workspace's current executor, read now: its runtime kind, `resourceId`, `reference`,
   * run and deadline. `null` while no runtime is launched yet.
   */
  runtime(): Promise<WorkspaceRuntimeInfo | null>;
  /** The image the workspace's latest launch booted, with its per-person capability. */
  image(): Promise<WorkspaceImage | null>;
  /** Exact typed artifact used by this workspace, including native provenance. */
  publication(): Promise<WorkspacePublication | null>;
  /**
   * Whether this workspace's processes can be started as a person's Linux user (`user` on
   * `exec()` and `sessions.open()`), read now (see {@link WorkspaceProcessUserCapability}).
   */
  processUser(): Promise<WorkspaceProcessUserCapability>;
  /**
   * What this handle knows of the launch that made it (from `workspaces.create()`), including the
   * executor `ready()` saw become ready. `undefined` on handles from `get()` / `list()`.
   */
  readonly launch: WorkspaceLaunch | undefined;
  /**
   * Resolves once the workspace runtime is live and ready to accept a run. The wait is bounded by
   * phase (see {@link WorkspaceReadyOptions}): an image build does not spend the readiness bound.
   * Rejects with `workspace_ready_timeout` past the readiness bound, `workspace_image_build_timeout`
   * past the image-build bound (the caller's, or the control plane's own), `workspace_image_build_stalled` when the build stopped making
   * progress (with the step it stopped on), and `workspace_not_ready` when the launch ended
   * otherwise (with the control plane's reason; a runtime's `unsupported-runtime-requirement`
   * refusal is one). A per-person launch the worker refused for its owner map rejects with the
   * refusal's own code: `owner-map-unsupported` when the image cannot apply the owner map,
   * `owner-map-unverified` when sealant cannot tell whether it does. A Boat workspace created
   * without `resources: "none"` on a deployment that has no resource gateway rejects with
   * `gateway-unavailable`: nothing was built and no VM was created.
   * When the handle came from `workspaces.create()` and `ready()` gives up on a bound, a stop is
   * requested before the error is thrown, so an abandoned launch does not keep running to its cap;
   * the error says whether the request was accepted (not that the workspace stopped). Options given
   * here win over the ones given to `create()`.
   */
  ready(options?: WorkspaceReadyOptions): Promise<this>;
  /**
   * Where the launch is while the workspace is not ready: queued, building its image (step N of
   * M), or booting. `null` once it is ready or has ended, and from a control plane that predates
   * launch phases.
   */
  phase(): Promise<WorkspacePhase | null>;
  /** Run a harness in this workspace. */
  readonly harness: HarnessRunner;
  /**
   * Execute one command deterministically in the workspace — no agent in the loop — recorded into a
   * run record like any other process. `argv[0]` is the executable, the rest its arguments.
   */
  exec(argv: readonly string[], options?: WorkspaceExecOptions): Promise<WorkspaceExecResult>;
  /**
   * `exec()` answered in one request: the control plane runs the command and answers once its
   * run settled, with its exit code and the first 64 KiB of its stdout and stderr. For short
   * commands (`git status`, a probe); a command held past the request's budget fails the run.
   * Rejects with code `exec_failed` when the run did not complete, as `exec()` does.
   */
  execSync(
    argv: readonly string[],
    options?: WorkspaceExecOptions,
  ): Promise<WorkspaceExecSyncResult>;
  /**
   * Point a standby working directory, or a bindable extra mount, at one subdirectory of its root
   * (sealantd ADR-0014). Synchronous: resolves once the daemon applied it. Returns every live
   * binding, which each relaunch re-applies.
   */
  bind(options: WorkspaceBindOptions): Promise<readonly WorkspaceBind[]>;
  /** Capture flush for capture-sourced workspaces (sealantd ADR-0015). */
  readonly capture: WorkspaceCapture;
  /** Interactive PTY sessions: open new ones, reattach to existing ones by id. */
  readonly sessions: WorkspaceSessions;
  /** Lifecycle events as an async stream. */
  events(): AsyncIterable<WorkspaceEvent>;
  /**
   * Stop the workspace: remove its runtime and settle it in the terminal "stopped" status.
   * Resolves `{ state: "stopped" }` once the runtime is observed gone, or at once when the stop
   * cancelled a launch still building its image (no runtime ever ran; the status reads `cancelled`). A capture-sourced
   * workspace is drained first (its unsaved captures shipped and confirmed saved), which can take
   * minutes; if the runtime is still up after a minute, resolves with what was observed instead:
   * `draining`, `kept` (the workspace keeps running because its work is not confirmed saved), or
   * `requested` (accepted, nothing more observed yet). Never reports a stop it did not observe.
   * `{ discardUnsaved: true }` ends it without saving its unsaved captures (see
   * `WorkspaceStopOptions`).
   */
  stop(options?: WorkspaceStopOptions): Promise<WorkspaceStopResult>;
  /**
   * Ask the control plane to recover this workspace's RETAINED executor now — one kept because
   * its disk holds work not confirmed saved. Where the runtime can (Docker) it is restarted on
   * its own disk, drained with a final flush, and only then removed; elsewhere it is reported and
   * kept. Resolves once the request is recorded; follow `details().captureDrain`.
   */
  recover(): Promise<WorkspaceRecoverResult>;
  /**
   * What the control plane last observed of this workspace's capture drain and retention, read
   * without stopping anything: the drain state and detail, whether the executor is RETAINED (and
   * how its recovery is going), the completion attestation it accepted, and the executor it is
   * about (runtime identity and launch identity). `null` when nothing was observed yet, or from a
   * control plane that predates it — which says nothing about whether the work is saved.
   */
  captureDrain(): Promise<WorkspaceCaptureDrain | null>;
  /** Restart the workspace into a fresh runtime — a new container, no filesystem carry-over. */
  restart(): Promise<Workspace>;
  /**
   * People's logins in this RUNNING workspace, one person per home (a person's home, a
   * conversation home, or `/root`). Needs a service key.
   */
  readonly credentials: WorkspaceCredentials;
  /**
   * A person's dotfiles applied into their home of this RUNNING workspace, as their Linux user
   * (see {@link WorkspaceDotfiles}).
   */
  readonly dotfiles: WorkspaceDotfiles;
  /**
   * Schedule the workspace to expire: `expire({ in: "2h" })` sets the TTL, `expire()` expires it
   * now (the platform reaper stops it shortly), `expire({ in: null })` clears the TTL.
   */
  expire(options?: { readonly in?: string | null }): Promise<void>;
  /**
   * The SSH gateway runs this workspace's SSH sessions as root from the next session channel on,
   * open connections included (`DELETE /v1/workspaces/:id/ssh-user`). The only change after
   * create: a workspace's user is its owner's, set by `sshAsOwner`, never named by a caller.
   */
  sshAsRoot(): Promise<void>;
  /**
   * Replace the workspace's network policy and brokered secrets (see
   * {@link CreateOptions.networkPolicy}). A running egress proxy takes the new policy at once and
   * closes the streams it no longer allows; `enforcement` says whether it did (see
   * {@link NetworkPolicyEnforcement}). Revocations still win: a secret id or host revoked earlier
   * stays refused whatever the new policy lists.
   *
   * Send a value in `brokeredSecretValues` for every secret listed. Checked here with the control
   * plane's rules first: a policy or secret that breaks one rejects with code
   * `invalid_network_policy` and sends nothing. A runtime that cannot enforce the policy refuses it
   * (`422`, `runtime-requirement-unsupported`) and the workspace keeps the policy it had.
   */
  applyNetworkPolicy(options: ApplyNetworkPolicyOptions): Promise<NetworkPolicyApplied>;
  /**
   * Take access away from the workspace: brokered secrets by `secretIds`, `hosts`, or `all` it
   * was granted. A revocation is stored before anything else happens, holds for the workspace's
   * life, restarts included, and wins over every policy applied later: a revoked secret id stays
   * revoked, so to grant a secret again, list it under a new `secretId`. A running egress proxy
   * closes every matching stream before this answers `enforced`. Name at least one of the three;
   * an empty revocation rejects with code `invalid_revocation` and sends nothing.
   */
  revokeAccess(options: RevokeAccessOptions): Promise<AccessRevoked>;
  /**
   * The workspace's network policy as the control plane holds it now: the policy, its brokered
   * secrets (never their values), every revocation, and what its running egress proxy last
   * confirmed.
   */
  networkPolicy(): Promise<WorkspaceNetworkPolicy>;
  /**
   * Open a raw TCP byte pipe (or a UDP datagram pipe) INSIDE the workspace — the primitive for
   * reaching a dev server or database the workspace runs. Protocol-agnostic:
   * nothing inspects or records the payload. One held WebSocket per forward;
   * rejects when nothing accepts the connection. The target host is a CLOSED
   * workspace-private set: the container's loopback (default), or `docker` —
   * the workspace-scoped Docker sidecar's alias, where `docker compose`
   * publishes its ports.
   *
   * With `flow: "bounded"`, a TCP forward whose two directions are bounded: the workspace's
   * producer is held back while `readable` is not read, and `writable` holds back its writer while
   * the workspace does not take the bytes. It resolves once sealant and the workspace runtime have
   * opened it, and rejects with a {@link ForwardDialError} that says why when they did not.
   */
  forward(port: number, options: BoundedWorkspaceForwardOptions): Promise<BoundedWorkspaceForward>;
  forward(port: number, options?: WorkspaceForwardOptions): Promise<WorkspaceForward>;
}

/**
 * One person's logins in the homes of a running workspace (see {@link Workspace.credentials}). A
 * home holds one person's logins while it is held: the first `put` names its person and a `put` for
 * anyone else is refused (`WorkspaceConflictError`, code `home-held`) until the home is released.
 * sealant writes a copy of each account (no refresh token, as at launch) owned by the home's owner,
 * mode 0600, and keeps it refreshed there; GitHub is written as `<home>/.config/gh/hosts.yml`.
 */
export interface WorkspaceCredentials {
  /**
   * Put `onBehalfOf`'s logins into `home`, which must exist (its owner owns the files). Resolves
   * with the home as it is afterwards. Rejects with `WorkspaceConflictError` and a body `code`:
   * `home-held` (another person's home; `/root` for anyone but the owner), `home-unusable`
   * (missing, not a directory, reached through a symbolic link, or a login directory linking out
   * of it), `home-busy` (another write into it is still running: retry), `workspace-not-running`,
   * `connected-account-invalid`, `connected-account-unsupported` (the login cannot be placed here); with
   * `WorkspaceNotFoundError` for an account `onBehalfOf` cannot name; with
   * `WorkspaceBadGatewayError` when the executor did not confirm the write. The body code is
   * `SealantApiError.reason`; a refused account is `reason` `connected-account-missing` (404) or
   * `connected-account-invalid` (409) with `provider` naming the account's provider, and nothing is
   * written.
   */
  put(options: WorkspaceCredentialsPutOptions): Promise<WorkspaceCredentialsPutResult>;
  /**
   * Release `home`: its login files are removed and its record deleted, so the home can be taken
   * again. Idempotent: `released` is `false` when it held nothing.
   */
  release(home: string): Promise<{ readonly released: boolean }>;
  /** The homes of the running executor and the logins sealant keeps in each, oldest first. */
  list(): Promise<readonly WorkspaceCredentialHome[]>;
  /**
   * Remove every login of `home` that is neither in `live` (the placements running processes hold)
   * nor the person's default. Answers the home as it is left, or `undefined` when it holds nothing.
   */
  prune(home: string, live: readonly string[]): Promise<WorkspaceCredentialHome | undefined>;
}

/**
 * A person's dotfiles in a running workspace (see {@link Workspace.dotfiles}): the same sources as a
 * create's {@link WorkspaceDotfilesOptions} (a repository cloned with no credential, caller-resolved
 * archives, or both) and the same applier (chezmoi, stow or copy, then each tree's bootstrap,
 * `./install.sh` by default), applied into the person's home. The clone, chezmoi, stow, the `copy`
 * manager and the bootstrap run as the person's user, and every file in the home is written as
 * them: sealantd unpacks archives outside every home, and a link the person planted is followed only
 * as them (see docs/connected-accounts-design.md §6g).
 */
export interface WorkspaceDotfiles {
  /**
   * Apply `options` as `user` into `home`, which must be the user's passwd home (an existing
   * directory of theirs, reached without a symbolic link). Resolves once every file is applied, with
   * the bootstrap still running when there is one: wait for it with `bootstrap.wait()`, or start
   * work beside it. Rejects with `SealantApiError` (`WorkspaceConflictError`) and a body `code`
   * (`error.reason`): `dotfiles-user-unsupported` (the workspace's sealantd cannot apply as a
   * user), `user-unknown`, `user-root`, `home-mismatch`, `home-unusable`, `home-held` (another
   * person's logins are held in the home), `workspace-not-running`; with `WorkspaceBadRequestError`
   * for root, a home under `/workspace`, a repository URL with a credential in it, or nothing to
   * apply; with `WorkspaceForbiddenError` without a service key; and
   * with `SealantError` code `dotfiles_failed` (the daemon's words) when the apply itself failed.
   */
  apply(options: WorkspaceDotfilesApplyOptions): Promise<WorkspaceDotfilesApplied>;
}

/** Options for {@link WorkspaceDotfiles.apply}. */
export interface WorkspaceDotfilesApplyOptions extends WorkspaceDotfilesOptions {
  /**
   * The Sealant user whose dotfiles these are (their `userId`): recorded on the run, and refused
   * (`home-held`) for a home whose logins another person holds. Needs a service key.
   */
  readonly onBehalfOf: string;
  /** The Linux user to apply as: a login name or a uid. Never root. */
  readonly user: string;
  /** The user's passwd home, e.g. `/home/m4lice000`. Never under `/workspace`. */
  readonly home: string;
}

/** What {@link WorkspaceDotfiles.apply} did. */
export interface WorkspaceDotfilesApplied {
  /** Whose dotfiles they are, as the run records them. */
  readonly onBehalfOf: string;
  readonly user: string;
  readonly home: string;
  /** The run that records the apply and the bootstrap's output (`harnessId` `dotfiles`). */
  readonly runId: string;
  /** The bootstrap, started as the user once every file was applied; `null` when none ran. */
  readonly bootstrap: WorkspaceDotfilesBootstrap | null;
}

/** A dotfiles bootstrap (`./install.sh`) running as the person. */
export interface WorkspaceDotfilesBootstrap {
  /** The bootstrap's process in the run's record. */
  readonly processId: string;
  /**
   * Resolves when the bootstrap ends, with its exit code (a datum: a failing `install.sh` resolves)
   * and its output. Rejects with `SealantError` code `dotfiles_failed` when its end was not observed
   * or it ran past 30 minutes (it is stopped).
   */
  wait(): Promise<WorkspaceDotfilesBootstrapResult>;
}

/** How a dotfiles bootstrap ended. */
export interface WorkspaceDotfilesBootstrapResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * A provider's account for {@link WorkspaceCredentials.put}: `true` for `onBehalfOf`'s default
 * account, a string naming one (name or id), `null` to remove that provider's login from the home
 * (the person has not connected it); `false` or absent leaves the provider as it is.
 */
export type WorkspaceCredentialsAccountChoice = boolean | string | null;

/** Options for {@link WorkspaceCredentials.put}. */
export interface WorkspaceCredentialsPutOptions {
  /** Absolute path of the home inside the executor; never under `/workspace`. */
  readonly home: string;
  /**
   * The Sealant user whose logins the home holds (their `userId`). The workspace stays the
   * client's owner's; only a service key may name someone else.
   */
  readonly onBehalfOf: string;
  /**
   * The home's owner, given together: a home that does not exist yet is made for them (0700, from
   * `/etc/skel`), so a put can run beside the `useradd` that makes the user. Without them a missing
   * home is refused (`home-unusable`).
   */
  readonly uid?: number;
  readonly gid?: number;
  readonly claude?: WorkspaceCredentialsAccountChoice;
  readonly codex?: WorkspaceCredentialsAccountChoice;
  readonly github?: WorkspaceCredentialsAccountChoice;
  readonly antigravity?: WorkspaceCredentialsAccountChoice;
  /**
   * pi's ChatGPT login (`true` selects the person's default pi account), written as the `openai-codex` entry of `<home>/.pi/agent/auth.json`. The file
   * is merged: its other entries stay, and a login the person made in pi is never replaced.
   */
  readonly pi?: WorkspaceCredentialsAccountChoice;
  /**
   * opencode's ChatGPT login, made the same way, as the `openai` entry of opencode's `auth.json`
   * (`<home>/.local/share/opencode/auth.json`, followed through links to where it really is,
   * which must be inside the home). A login the person made in opencode is never replaced, and a
   * release removes only sealant's copy.
   */
  readonly opencode?: WorkspaceCredentialsAccountChoice;
  /**
   * Write what the person has connected and leave out the rest, in this one call: a provider whose
   * account is refused (`connected-account-missing`, `-invalid` or `-unsupported`) is not written,
   * its login is removed from the home as `null` would remove it, and the result's `skipped` says
   * which and why, instead of the whole put rejecting. Any other refusal still rejects.
   */
  readonly partial?: boolean;
  /**
   * The placements running processes hold in this home: a provider whose file one of them holds is
   * not written over with another login. Requires `features().credentialPlacements`.
   */
  readonly live?: readonly string[];
}

/** A provider a partial {@link WorkspaceCredentials.put} left out, and why. */
export interface WorkspaceCredentialSkip {
  readonly provider: "claude" | "codex" | "github" | "antigravity" | "pi" | "opencode";
  /** The account's refusal, as a whole put would have rejected with it. */
  readonly reason:
    | "connected-account-missing"
    | "connected-account-invalid"
    | "connected-account-unsupported"
    /** Its login file cannot be written in the home (not a file, another hard link, or outside it). */
    | "login-file-unusable";
  readonly message: string;
}

/** What {@link WorkspaceCredentials.put} resolves with: the home, and what it left out. */
export interface WorkspaceCredentialsPutResult extends WorkspaceCredentialHome {
  /** A partial put's left-out providers, in the order named; always empty for a whole put. */
  readonly skipped: readonly WorkspaceCredentialSkip[];
}

/** One login written into one home: its id stays the same while a refresh moves its revision. */
export interface CredentialPlacementReceipt {
  readonly placementId: string;
  readonly accountId: string;
  readonly revision: number;
  readonly login: CredentialPlacementLogin;
  readonly pinned: boolean;
}

/**
 * What a placed login spends. A key carries its last four characters; a Claude key also the
 * absolute path of its file in the home, for an `apiKeyHelper` such as `cat <keyPath>`. A key with
 * an endpoint carries its `baseUrl`, which nothing in the home holds: the harness's launch sets it
 * (Claude's `ANTHROPIC_BASE_URL`, a Codex model provider).
 */
export type CredentialPlacementLogin =
  | { readonly kind: "subscription" }
  | {
      readonly kind: "api-key";
      readonly suffix: string;
      readonly keyPath?: string;
      readonly baseUrl?: EndpointUrl;
    };

/** A receipt associated with the provider slot it occupies in this home. */
export interface WorkspaceCredentialPlacementReceipt extends CredentialPlacementReceipt {
  readonly provider: "claude" | "codex" | "github" | "antigravity" | "pi" | "opencode";
}

/** One account whose copy a home holds. */
export interface WorkspaceCredentialHomeAccount {
  readonly connectedAccountId: string;
  /** The account's name under its provider, as it is now. */
  readonly name: string;
}

/** One home of a running workspace and the logins sealant keeps in it. */
export interface WorkspaceCredentialHome {
  /** One receipt per login written there. Absent from a control plane without placements. */
  readonly placements?: readonly WorkspaceCredentialPlacementReceipt[];
  readonly home: string;
  /** The one person whose logins the home holds. */
  readonly onBehalfOf: string;
  /**
   * By provider, the account whose login holds the provider's one file. Claude keys are not here:
   * the receipts in `placements` say which logins a home holds.
   */
  readonly accounts: {
    /** The account of Claude's subscription file, never a Claude key's. */
    readonly claude?: WorkspaceCredentialHomeAccount;
    readonly codex?: WorkspaceCredentialHomeAccount;
    readonly github?: WorkspaceCredentialHomeAccount;
    readonly antigravity?: WorkspaceCredentialHomeAccount;
    /** The pi account placed in this home. */
    readonly pi?: WorkspaceCredentialHomeAccount;
    /** The opencode account placed in this home. */
    readonly opencode?: WorkspaceCredentialHomeAccount;
  };
}

/**
 * Whether an image can run Mend's per-person layout on the deployment's runtime: its sealantd runs
 * processes and dotfiles as a user and restores owners, it has `sudo`, `useradd` and `setfacl`, no
 * user or group in 40000–49999 but `mend`, it is not a nix image, and the runtime's `/workspace`
 * takes ACLs. What is not known is `unknown`, never `supported`.
 */
export interface WorkspaceImagePersonLayout {
  readonly status: "supported" | "unsupported" | "unknown";
  /**
   * Stable codes of what the image or the runtime lacks (`setuid-sudo`, `setpriv`,
   * `git-safe-directory`, `acl`, …).
   */
  readonly missing: readonly string[];
  /** What could not be read (`probe`, `sealantd`, `flock`, `git-safe-directory`, `acl`). */
  readonly unknown: readonly string[];
  /** The runtime the answer is for: the deployment's default adapter. */
  readonly runtime: string;
  /** ACLs on that runtime's `/workspace`, as the operator declared them. */
  readonly acl: "supported" | "unsupported" | "unknown";
}

/**
 * Whether a workspace's processes can be started as a person's Linux user (`user` on `exec()` and
 * `sessions.open()`): `supported` when the sealantd of the image its latest launch booted reports
 * `exec.user`, `unsupported` when it does not or the runtime never runs a process as a user
 * (Cloudflare), `unknown` when nothing says (an image built before the probe, or a control plane
 * from before this report). An exec or session as a user asks the running daemon, whose answer
 * decides.
 */
export type WorkspaceProcessUserCapability = "supported" | "unsupported" | "unknown";

/**
 * What the control plane can do that an older one cannot (`sealant.features()`): detect these
 * instead of reading a version, which a self-built control plane reports as `0.0.0`. A control
 * plane from before a feature reports it `false`.
 */
export interface SealantFeatures {
  /**
   * `user` on `exec()` and `sessions.open()` is honoured, on the control plane's as-user routes.
   * Each workspace's own answer is `workspace.processUser()`; a call as a user on a workspace that
   * cannot is refused there (code `user-unsupported`), never run as another user.
   */
  readonly processUserRoutes: boolean;
  /** `workspace.dotfiles.apply()`: a person's dotfiles applied as their user. */
  readonly dotfilesApply: boolean;
  /** `partial: true` on `workspace.credentials.put()`. */
  readonly credentialsPartialPut: boolean;
  /** `pi` and `opencode` on `workspace.credentials.put()`. */
  readonly credentialsPiOpencode: boolean;
  /** `ownerMap` on a capture source. */
  readonly captureOwnerMap: boolean;
  /** `sshAsOwner` on a create and `workspace.sshAsRoot()`: SSH sessions as the owner's user. */
  readonly workspaceSshUser: boolean;
  /** `users.bindPerson()`: a user's person, bound once. */
  readonly personBinding: boolean;
  /**
   * Removing an SSH key (`sshKeys.remove()`) ends the gateway connections opened with it, within
   * a minute; from an older control plane they stay open until the workspace stops.
   */
  readonly sshKeyRemovalEndsConnections: boolean;
  /**
   * A default account per provider is a choice: `connectedAccounts.setDefault()`, `accountId` and
   * `makeDefault` on `connect()`. On an older control plane the default is the account named
   * `default`.
   */
  readonly connectedAccountDefaults: boolean;
  /**
   * `login` on `connect()` (a secret of the other login class is refused), Claude and Codex API
   * keys beside a subscription, `ConnectedAccount.login`, and `hasApiKeyHistory` from
   * `connectedAccounts.listWithHistory()`.
   */
  readonly connectedAccountLoginClass: boolean;
  /**
   * `ownerMap` is taken on Kubernetes (runc): each person's `sudo` works in the Pod, and images the
   * cluster builds record the probe a per-person launch checks. From an older control plane a
   * create with `ownerMap` on Kubernetes is refused.
   */
  readonly kubernetesPersonLayout: boolean;
  /** Credential homes answer placement receipts; a put takes `live`; `prune` exists. */
  readonly credentialPlacements: boolean;
  /**
   * Claude and Codex API keys are placed into homes: a Claude key's receipt carries `keyPath`, the
   * file an `apiKeyHelper` reads. A launch at `$HOME` still refuses a Claude key.
   */
  readonly connectedAccountApiKeys: boolean;
  /**
   * A Claude or Codex API key connects with an `endpoint`: `login.endpointHost` names its host, a
   * placement receipt carries its `baseUrl`, and inference sends the exchange there.
   */
  readonly connectedAccountEndpoints: boolean;
  /**
   * `allowedLogin` on `inference.respond()` (a key is refused when it says `subscription`),
   * `receipt` on its answers and errors, and inference on a Claude API key.
   */
  readonly inferenceAllowedLogin: boolean;
  /**
   * `credentials.antigravity` on `inference.respond()`, and a profile's antigravity binding when it
   * has no claude or codex one.
   */
  readonly inferenceAntigravity: boolean;
}

/** Tagged artifact facts reported by the control plane. */
export type WorkspacePublication = WireWorkspacePublication;

/** A published workspace image. */
export interface WorkspaceImage {
  readonly reference: string;
  readonly digestReference: string;
  readonly digest: string;
  /** Absent from control planes before the per-person capability. */
  readonly personLayout?: WorkspaceImagePersonLayout;
}

/** What a create would build, read before it (see `workspaces.inspectImage`). */
export interface WorkspaceImageInspection {
  /** `workspaces.imageKey(options)`: the key to keep the answer under. */
  readonly imageKey: string;
  /** The hash of the image plan: one per distinct build input. */
  readonly planHash: string;
  /** The latest image published for the plan, when this owner has built one. */
  readonly image?: WorkspaceImage;
  readonly publication?: WorkspacePublication;
  /** The image's per-person capability (`unknown` when none has been built yet). */
  readonly personLayout: WorkspaceImagePersonLayout;
}

/** A runtime family a workspace runs on (`CreateOptions.runtime`). */
export type WorkspaceRuntimeKind = WorkspaceRuntimeInfo["kind"];

/** Something a runtime does not do, and the sentence to show a person who asks for it. */
export interface RuntimeUnsupported {
  readonly supported: false;
  readonly message: string;
}

/**
 * Whether a runtime does one thing. A create that asks a runtime for an unsupported item is
 * refused (422) with the same `message`.
 */
export type RuntimeCapability = { readonly supported: true } | RuntimeUnsupported;

/** A CPU architecture workspaces run on. */
export type RuntimeArchitecture = "x86_64" | "aarch64";

/** What one runtime supports (see `workspaces.runtimes`). */
export interface RuntimeSupport {
  readonly runtime: WorkspaceRuntimeKind;
  /** The managed OS families that run on this runtime (`CreateOptions` image `os`). */
  readonly os: {
    readonly ubuntu: RuntimeCapability;
    readonly nix: RuntimeCapability;
    readonly arch: RuntimeCapability;
    readonly fedora: RuntimeCapability;
  };
  /** A workspace built from a base image of its own. */
  readonly customImage: RuntimeCapability;
  /** Directories of the deployment's own servers bound into the workspace (`mount` sources). */
  readonly hostDirectories: RuntimeCapability;
  /** Docker inside the workspace. */
  readonly docker: RuntimeCapability;
  /** The workspace run under gVisor (`runsc`). */
  readonly gvisor: RuntimeCapability;
  /** Kubernetes Secrets, ConfigMaps and a service account read into the workspace. */
  readonly clusterEnv: RuntimeCapability;
  /** A workspace started by cloning a repository rather than from a capture. */
  readonly gitSource: RuntimeCapability;
  /** Dotfiles sent with the create as archives. */
  readonly dotfilesArchives: RuntimeCapability;
  /** A screen (an X display) inside the workspace, and the CPU architectures it runs on. */
  readonly screen:
    | { readonly supported: true; readonly architectures: readonly RuntimeArchitecture[] }
    | RuntimeUnsupported;
  /** Ports inside the workspace the runtime holds for itself; nothing else can listen on them. */
  readonly reservedPorts: readonly number[];
  /**
   * A project's resources linked to the workspace: `live` reaches a running workspace when it is
   * linked, `next-start` only once the workspace starts again.
   */
  readonly resources:
    | { readonly supported: true; readonly attach: "live" | "next-start" }
    | RuntimeUnsupported;
  /** Whether a workspace that sits idle costs money, and the sentence that says so. */
  readonly idleCost: { readonly charged: boolean; readonly message: string };
  /**
   * What the runtime enforces of a network policy (`CreateOptions.networkPolicy`,
   * `CreateOptions.brokeredSecrets`). A create that asks for an unsupported item is refused, never
   * run with less. Absent from control planes that predate network policies: such a control plane
   * enforces none, so ask it for none.
   */
  readonly networkPolicy?: {
    /** The workspace in its own VM (`networkPolicy.requireVmIsolation`). */
    readonly vmIsolation: RuntimeCapability;
    /** `networkPolicy.mode: "restricted"`. */
    readonly restricted: RuntimeCapability;
    /** Restricted egress together with Docker inside the workspace. */
    readonly restrictedWithDocker: RuntimeCapability;
    /** Any brokered secret, whatever the mode. */
    readonly brokeredSecrets: RuntimeCapability;
  };
}

/** The runtimes this control plane launches workspaces on (see `workspaces.runtimes`). */
export interface WorkspaceRuntimes {
  /** The runtime a create that names none runs on. It is listed first. */
  readonly default: WorkspaceRuntimeKind;
  /** One entry per runtime this install launches; a runtime not listed is one it cannot. */
  readonly runtimes: readonly RuntimeSupport[];
}

/**
 * What became of a policy change or a revocation on the running workspace:
 *
 * - `enforced`: the workspace's egress proxy confirmed it. For a revocation, every matching stream
 *   was closed first.
 * - `pending`: it is stored, and the proxy has not confirmed it yet because it could not be
 *   reached. sealant keeps sending it; a proxy that misses a revocation is stopped, so nothing
 *   revoked stays reachable.
 * - `next-start`: it is stored, and no egress proxy runs for the workspace now (it is not running,
 *   or runs without one). It applies when the workspace next starts.
 */
export type NetworkPolicyEnforcement = "enforced" | "pending" | "next-start";

/** A new network policy for a workspace (see {@link Workspace.applyNetworkPolicy}). */
export interface ApplyNetworkPolicyOptions {
  readonly networkPolicy: NetworkPolicy;
  /** The workspace's brokered secrets from now on (see {@link CreateOptions.brokeredSecrets}). */
  readonly brokeredSecrets?: readonly BrokeredSecret[];
  /** A value for every secret in `brokeredSecrets`, keyed by its `secretRef`. */
  readonly brokeredSecretValues?: Readonly<Record<string, string>>;
}

/** What {@link Workspace.applyNetworkPolicy} answers. */
export interface NetworkPolicyApplied {
  /** The hash of the policy the workspace now holds. */
  readonly policyHash: string;
  /** The workspace's revocation watermark: every revocation up to it still holds. */
  readonly revocationWatermark: number;
  readonly enforcement: NetworkPolicyEnforcement;
  /** Streams the proxy closed because the new policy no longer allows them (`enforced` only). */
  readonly closed?: number;
}

/** What to revoke (see {@link Workspace.revokeAccess}). At least one of the three. */
export interface RevokeAccessOptions {
  /** Brokered secrets, by `secretId`. */
  readonly secretIds?: readonly string[];
  /** Hosts the workspace may no longer reach. */
  readonly hosts?: readonly string[];
  /** Every grant the workspace holds. */
  readonly all?: boolean;
}

/** What {@link Workspace.revokeAccess} answers. */
export interface AccessRevoked {
  /** The watermark this revocation is stored under. */
  readonly revocationWatermark: number;
  readonly enforcement: NetworkPolicyEnforcement;
  /** Streams the proxy closed (`enforced` only). */
  readonly closed?: number;
}

/** One revocation a workspace holds. */
export interface WorkspaceAccessRevocation {
  readonly revocationWatermark: number;
  readonly kind: "secret" | "host" | "all";
  /** The secret id or host; absent for `all`. */
  readonly target?: string;
  /** ISO-8601 instant it was stored. */
  readonly revokedAt: string;
}

/** A workspace's network policy as the control plane holds it (see {@link Workspace.networkPolicy}). */
export interface WorkspaceNetworkPolicy {
  /** Absent for a workspace created without one. */
  readonly networkPolicy?: NetworkPolicy;
  /** Never their values. */
  readonly brokeredSecrets: readonly BrokeredSecret[];
  readonly revocationWatermark: number;
  readonly revocations: readonly WorkspaceAccessRevocation[];
  /** The current run's egress proxy; absent when the workspace has none. */
  readonly proxy?: {
    readonly runId: string;
    /** The policy hash the proxy last confirmed; absent before it confirmed one. */
    readonly confirmedPolicyHash?: string;
    /** The revocation watermark the proxy last confirmed; absent before it confirmed one. */
    readonly confirmedRevocationWatermark?: number;
  };
}

/** Where a launch writes its logins (see {@link CreateOptions.credentialsHome}). */
export interface WorkspaceCredentialsHomeOptions {
  /** Absolute path of the home inside the executor, e.g. `/home/m4lice000`. */
  readonly path: string;
  /** The home's owner: the uid its user will have. */
  readonly uid: number;
  /** The owner's group. */
  readonly gid: number;
}

/** Options for {@link Workspace.forward}. */
export interface WorkspaceForwardOptions {
  /** Only a bounded forward has a `flow`. */
  readonly flow?: never;
  /** Only a bounded forward can be bound to a session. */
  readonly session?: never;
  /** Target inside the workspace: its loopback (default) or the Docker sidecar. */
  readonly host?: "127.0.0.1" | "localhost" | "docker";
  /**
   * Forward transport. TCP (default) is a byte stream; `"udp"` opens a
   * connected UDP socket where one frame on this pipe is exactly one
   * datagram, both directions. UDP has no connection handshake: opening
   * succeeds even when nothing listens yet — datagrams simply drop.
   */
  readonly protocol?: "tcp" | "udp";
}

/**
 * A live port forward — one WebSocket, held until `close()` or the remote
 * closes. A raw duplex byte stream: write with `send`, read from `output`,
 * signal outbound EOF with `eof` (half-close; inbound keeps flowing).
 */
export interface WorkspaceForward {
  /** Write bytes toward the workspace port on the held socket. */
  send(input: Uint8Array): void;
  /** Half-close: no more outbound bytes; the remote's response keeps flowing. */
  eof(): void;
  /** Bytes from the workspace port, until the remote closes or `close()`. */
  readonly output: AsyncIterable<Uint8Array>;
  /** Resolves when the forward ends: the remote closed (`"end"`) or the socket closed. */
  readonly closed: Promise<"end" | "closed">;
  /** Tear the forward down. */
  close(): void;
}

/**
 * Where a bounded forward goes: the port on the workspace's loopback (default) or on the Docker
 * sidecar, whatever holds it; or, with `session`, the port on the loopback only when a process of
 * that session holds it. A bound forward resets with `owner-exited` once the session's leader exits.
 */
export type BoundedForwardTarget =
  | { readonly host?: "127.0.0.1" | "localhost" | "docker"; readonly session?: never }
  | { readonly host?: "127.0.0.1" | "localhost"; readonly session: string };

/** Options for a bounded {@link Workspace.forward}. TCP only. */
export type BoundedWorkspaceForwardOptions = BoundedForwardTarget & {
  readonly flow: "bounded";
  /** Gives up opening the forward; an open forward ignores it. */
  readonly signal?: AbortSignal;
  /** How long opening may take before it rejects, in milliseconds. 30 000 by default. */
  readonly deadlineMs?: number;
};

/**
 * Why a bounded forward was reset: a reason either side sent, `connection-lost` when the socket
 * closed with neither a `fin` nor a reset, `unrecognized-reset` when sealant sent a reason newer
 * than this SDK (kept in `wireReason`), or `workspace-ended` when the workspace ended the forward
 * before it took everything written to it. A write after the workspace ended fails with
 * `workspace-ended` too.
 */
export type ForwardResetCause =
  | ForwardResetReason
  | "connection-lost"
  | "unrecognized-reset"
  | "workspace-ended";

/**
 * How a bounded forward ended: the workspace closed its side after it took everything written to
 * it (`end`), or the forward was reset.
 */
export type BoundedWorkspaceForwardClose =
  | { readonly kind: "end" }
  | { readonly kind: "reset"; readonly reason: ForwardResetCause; readonly wireReason?: string };

/**
 * A bounded forward. Reading `readable` is what lets the workspace send more; `writer.ready` waits
 * while the workspace can take no more; `writable.close()` half-closes toward the workspace. Wrap
 * it as a Node stream with `Duplex.fromWeb(forward)`. The streams are typed as `node:stream/web`'s,
 * which `Duplex.fromWeb` accepts also where the DOM's stream types are loaded.
 *
 * A reset fails both streams with a `ForwardResetError`, at once: data the workspace sent that was
 * not read yet is dropped. When the workspace ends first, `readable` still yields all it sent, and
 * the writer fails with `workspace-ended` only if something written did not reach the workspace.
 */
export interface BoundedWorkspaceForward {
  readonly readable: NodeReadableStream<Uint8Array>;
  readonly writable: NodeWritableStream<Uint8Array>;
  /** What the forward is bound to. */
  readonly binding: ForwardBinding;
  readonly closed: Promise<BoundedWorkspaceForwardClose>;
  /** Resets both directions. */
  close(): void;
}

// ---------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------

export interface RunOptions {
  /**
   * Stops the call. Aborting before `run()` or `start()` resolves cancels its requests and the
   * wait, and the call rejects with `signal.reason` (an `AbortError` unless you abort with your
   * own reason). It does not cancel a run the control plane has already accepted: that run goes
   * on. Pass an `idempotencyKey` too, and calling again with the same key answers that run
   * instead of starting another. Once `start()` has resolved, the signal is no longer watched.
   */
  readonly signal?: AbortSignal;
  /**
   * Your key for this run, unique per run you mean to start. A call that repeats a key of the
   * same owner answers the run the first call started, as it is now, instead of starting another,
   * and a create lost to a dropped connection is retried safely. A key is never reused for a run
   * in another workspace: that call rejects.
   */
  readonly idempotencyKey?: string;
  /**
   * Opaque correlation bag ({ projectId, sessionId, ... }): stored verbatim by the platform and
   * echoed on reads. No platform-side semantics.
   */
  readonly metadata?: Readonly<Record<string, unknown>>;
  /**
   * How long `run()` waits for the run to finish, in milliseconds, before it rejects with
   * `SealantTimeoutError` (`run_timeout`). Default 30 minutes; `Infinity` waits for as long as the
   * run goes. The run itself goes on server-side either way. `start()` does not wait, so ignores it.
   */
  readonly timeoutMs?: number;
}

/** Options for {@link Run.wait}. */
export interface RunWaitOptions {
  /**
   * How long to wait for the run to finish, in milliseconds, before rejecting with
   * `SealantTimeoutError` (`run_wait_timeout`). Default 30 minutes; `Infinity` waits for as long
   * as the run goes. The run itself goes on server-side either way.
   */
  readonly timeoutMs?: number;
  /** Stops the wait: it rejects with `signal.reason`. The run goes on server-side. */
  readonly signal?: AbortSignal;
}

/** Options for opening an interactive PTY session. */
/**
 * How a session's leader is wired. `pty` (default) allocates a pseudoterminal — interactive
 * shells and TUIs. `pipe` gives the leader plain stdio pipes and no tty — the shape for processes
 * that speak a byte protocol over stdin/stdout (JSON-RPC / NDJSON servers such as
 * `codex app-server`): `send` feeds stdin, `output`/`attach` carry stdout byte-exact, stderr is
 * recorded as diagnostics only, and `resize` is rejected.
 */
export type SessionMode = "pty" | "pipe";

export interface SessionOptions {
  /** Working directory inside the workspace (defaults to the repository root). */
  readonly cwd?: string;
  /** Extra environment for the session process (not for secrets — use `credentials`). */
  readonly env?: Readonly<Record<string, string>>;
  readonly cols?: number;
  readonly rows?: number;
  readonly term?: string;
  /** Leader wiring; defaults to `pty`. `cols`/`rows`/`term` are ignored for `pipe`. */
  readonly mode?: SessionMode;
  /** Opaque correlation bag, stored verbatim and echoed on reads. */
  readonly metadata?: Readonly<Record<string, unknown>>;
  /**
   * Run the process as this Linux user: a user name of the image's passwd, or a numeric uid. The
   * workspace's sealantd starts it as that passwd entry: its uid, gid, supplementary groups and
   * `HOME`, `USER`, `LOGNAME` and `SHELL`, umask 0002, a private `TMPDIR` and `XDG_RUNTIME_DIR`,
   * the image's person environment, and none of the daemon's logins. Only a person Mend made (a uid
   * in 40001–49999 whose primary group is `mend`, never root), on a workspace whose sealantd
   * reports `exec.user` (`workspace.processUser()`). Never run as anyone else in its place: the
   * SDK sends it only to a control plane that reports the feature (`features().processUserRoutes`, read
   * once per client) and rejects with code `user-unsupported` otherwise; the control plane refuses
   * any other user or workspace with `WorkspaceConflictError` / `SessionConflictError`, body code
   * `user-unsupported`, its message saying why (the workspace's sealantd does not run processes as
   * another user, the user is not in range, or it does not exist yet). Nothing is started either
   * way. The workspace's sealantd checks the passwd entry again and starts the process only as one
   * of its owner map's people or a person in Mend's reserved range (a uid in 40001–49999 whose
   * primary group is 40000); root and anyone outside the range are refused. The run records the
   * user (`user` on the run), never more of the process.
   */
  readonly user?: string;
}

/** Runs a harness in a workspace, one-shot or interactive. */
export interface HarnessRunner {
  /** BLOCKING: resolves once the harness has terminally completed; `result`/`changes` are settled. */
  run(prompt: string, options?: RunOptions): Promise<Run>;
  /** NON-BLOCKING: returns a live handle immediately for streaming via `run.record.stream()`. */
  start(prompt: string, options?: RunOptions): Promise<Run>;
  /** Opens an interactive PTY session running the harness's launch command. */
  session(options?: SessionOptions): Promise<InteractiveSession>;
}

export type RunOutcome = "completed" | "failed";

/** Lifecycle status of a run (harness execution). */
export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface RunResult {
  /** Raw lifecycle status (honest for non-terminal runs read via `runs.get`). */
  readonly status: RunStatus;
  /** Coarse terminal outcome: `completed` only when the run completed; otherwise `failed`. */
  readonly outcome: RunOutcome;
  readonly exitCode: number;
  readonly summary?: string;
}

export type FileChangeKind = "added" | "modified" | "deleted" | "renamed";

export interface RunFileChange {
  readonly path: string;
  readonly change: FileChangeKind;
  /** Previous path for a rename. */
  readonly oldPath?: string;
}

export interface RunChanges {
  readonly files: readonly RunFileChange[];
  /** The unified diff of everything that changed. */
  diff(): Promise<string>;
  /**
   * Whether the run's changes were read. `false`: they were not (the run has not ended, or the
   * reading failed), and the empty `files` and `diff` say nothing about what changed.
   */
  readonly available?: boolean;
  /** Why the changes are not available, when `available` is `false`. */
  readonly unavailableReason?: string;
}

export interface ArtifactRef {
  readonly name: string;
  readonly bytes: number;
  readonly contentType?: string;
}

export interface RunArtifacts {
  list(): Promise<readonly ArtifactRef[]>;
  get(name: string): Promise<Uint8Array>;
}

// ---------------------------------------------------------------------------------------------
// Record events — the typed taxonomy behind the timeline
// ---------------------------------------------------------------------------------------------
//
// HAND-WRITTEN mirrors of the platform's record-event payloads (mapped in the facade via the
// `@sealant/api-contracts` schemas). Conventions, straight from the wire: uint64/int64 fields are
// DECIMAL STRINGS (values past 2^53 survive), and protocol enum fields are NUMBERS (`RuntimeState`,
// `ExitReason`, `StreamKind` — stdout = 2, stderr = 3 —, `FileChangeKind`, `FileType`,
// `NetworkScheme`, `EventPriority`).

/** The runtime daemon's lifecycle state changed. `state` is a numeric `RuntimeState`. */
export interface RuntimeStateChangedEvent {
  readonly state: number;
  readonly reason?: string | undefined;
}

/** Periodic runtime liveness signal. `state` is a numeric `RuntimeState`. */
export interface RuntimeHeartbeatEvent {
  readonly state: number;
}

/** A supervised process began executing. */
export interface ProcessStartedEvent {
  readonly pid: number;
  readonly pgid: number;
  readonly pidfd: boolean;
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  /** Wall clock at start, microseconds (decimal string). */
  readonly startedAt: string;
}

/** A supervised process ended. `reason` is a numeric `ExitReason`. */
export interface ProcessExitedEvent {
  readonly exitCode?: number | undefined;
  readonly signal?: number | undefined;
  readonly reason: number;
  /** Wall-clock duration, microseconds (decimal string). */
  readonly durationMicros: string;
}

/**
 * A run of process output. Raw bytes live in the artifact store (fetch byte-exact text via
 * `record.scrollback()`); the event carries counts and a content hash. `stream` is a numeric
 * `StreamKind` (stdout = 2, stderr = 3).
 */
export interface IoChunkEvent {
  readonly stream: number;
  readonly byteCount: string;
  readonly streamOffset: string;
  readonly contentAlgo?: string | undefined;
  readonly contentHash?: string | undefined;
  readonly transform?:
    | {
        readonly redacted: boolean;
        readonly truncated: boolean;
        readonly coalesced: boolean;
        readonly originalByteCount?: string | undefined;
      }
    | undefined;
}

/** The runtime dropped events under pressure. `priority` is a numeric `EventPriority`. */
export interface TelemetryDroppedEvent {
  readonly reason: string;
  readonly count: string;
  readonly priority: number;
}

/** Filesystem entry metadata attached to a change. `fileType` is a numeric `FileType`. */
export interface FileEntryData {
  readonly path: string;
  readonly fileType: number;
  readonly size: string;
  readonly mtimeMicros: string;
  readonly mode: number;
  readonly hash?: string | undefined;
  readonly symlinkTarget?: string | undefined;
}

/** A watched file changed. `kind` is a numeric `FileChangeKind`. */
export interface FileChangeEvent {
  readonly kind: number;
  readonly path: string;
  readonly renameFrom?: string | undefined;
  readonly entry?: FileEntryData | undefined;
  readonly certain: boolean;
}

/** The file watcher overflowed — changes under `root` may have been missed. */
export interface FileWatchOverflowEvent {
  readonly root: string;
}

/** A filesystem snapshot pass finished. */
export interface FileSnapshotCompletedEvent {
  readonly root: string;
  readonly fileCount: string;
}

/** Aggregate before/after diff counts became available. */
export interface FileDiffAvailableEvent {
  readonly added: string;
  readonly modified: string;
  readonly deleted: string;
  readonly renamed: string;
}

/** An outbound network request the run made. `scheme` is a numeric `NetworkScheme`. */
export interface NetworkRequestEvent {
  readonly scheme: number;
  readonly method?: string | undefined;
  readonly host: string;
  readonly port: number;
  readonly path?: string | undefined;
  readonly status?: number | undefined;
  readonly bytesSent: string;
  readonly bytesReceived: string;
  readonly durationMicros: string;
}

/** A network source the run touched — the raw material of a "sources the agent opened" trail. */
export interface NetworkSourceObservedEvent {
  readonly host: string;
  readonly resolvedIps: readonly string[];
  readonly port: number;
  readonly scheme?: number | undefined;
  readonly method?: string | undefined;
  readonly path?: string | undefined;
  readonly status?: number | undefined;
}

/** Fields shared by every timeline entry, independent of its kind. */
export interface TimelineEntryBase {
  readonly sequence: bigint;
  readonly occurredAt: string;
  /** One-line human summary of the event. */
  readonly summary: string;
  /** Correlation id of the producing process, when attributable. */
  readonly processId?: string | undefined;
}

/**
 * A single ordered entry in the execution record's timeline, DISCRIMINATED by `kind`: switch on it
 * and `data` narrows to the event's typed payload. The `"unknown"` case is the forward-compatibility
 * path — it carries kinds newer than this SDK (or payloads that failed their schema) with the wire
 * kind preserved in `rawKind` and the payload verbatim in `data`.
 */
export type TimelineEntry =
  | (TimelineEntryBase & {
      readonly kind: "runtimeStateChanged";
      readonly data: RuntimeStateChangedEvent;
    })
  | (TimelineEntryBase & {
      readonly kind: "runtimeHeartbeat";
      readonly data: RuntimeHeartbeatEvent;
    })
  | (TimelineEntryBase & { readonly kind: "processStarted"; readonly data: ProcessStartedEvent })
  | (TimelineEntryBase & { readonly kind: "processExited"; readonly data: ProcessExitedEvent })
  | (TimelineEntryBase & { readonly kind: "ioChunk"; readonly data: IoChunkEvent })
  | (TimelineEntryBase & {
      readonly kind: "telemetryDropped";
      readonly data: TelemetryDroppedEvent;
    })
  | (TimelineEntryBase & { readonly kind: "fileChange"; readonly data: FileChangeEvent })
  | (TimelineEntryBase & {
      readonly kind: "fileWatchOverflow";
      readonly data: FileWatchOverflowEvent;
    })
  | (TimelineEntryBase & {
      readonly kind: "fileSnapshotCompleted";
      readonly data: FileSnapshotCompletedEvent;
    })
  | (TimelineEntryBase & {
      readonly kind: "fileDiffAvailable";
      readonly data: FileDiffAvailableEvent;
    })
  | (TimelineEntryBase & { readonly kind: "networkRequest"; readonly data: NetworkRequestEvent })
  | (TimelineEntryBase & {
      readonly kind: "networkSourceObserved";
      readonly data: NetworkSourceObservedEvent;
    })
  | (TimelineEntryBase & {
      readonly kind: "unknown";
      /** The kind as received on the wire — set when this SDK version doesn't model it. */
      readonly rawKind: string;
      readonly data: unknown;
    });

/** A re-fold of the record up to some point — scrubable by sequence. */
export interface RunReplay {
  readonly entries: readonly TimelineEntry[];
  /** The entry at (or the last entry at-or-before) `sequence`. */
  at(sequence: bigint): TimelineEntry | undefined;
}

/** One terminal command the run executed, reconstructed from the record (not raw event noise). */
export interface RunCommand {
  /** The executable that ran (e.g. `"opencode"`). */
  readonly executable: string;
  /**
   * Its arguments, which the platform no longer stores: they can carry secrets. Empty for every
   * command recorded since; `argCount` says how many there were.
   */
  readonly args: readonly string[];
  /** How many arguments the command was started with. Always set by `record.commands()`. */
  readonly argCount?: number;
  /**
   * A ready-to-read line, e.g. `opencode (2 arguments not recorded)`. A command recorded before
   * arguments were withheld reads in full, e.g. `opencode run "fix the test"`.
   */
  readonly command: string;
  /** Working directory the command ran in. */
  readonly cwd?: string;
  /** Exit code, when the command exited normally. */
  readonly exitCode?: number;
  /** Signal number, when the command was terminated by a signal instead. */
  readonly signal?: number;
  /** Wall-clock duration in milliseconds, when known. */
  readonly durationMs?: number;
  /** Bytes the command wrote to stdout / stderr (full text is available via `scrollback`). */
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
}

/** Provenance-honest report of any gaps detected in the recorded stream. */
export interface LossReport {
  readonly complete: boolean;
  // Boundaries are optional: some span kinds (early_close, a bare dropped-count) carry no sequence
  // range. They are passed through only when present — never fabricated.
  readonly spans: readonly { readonly fromSequence?: bigint; readonly toSequence?: bigint }[];
}

export interface RunSummary {
  readonly runId: string;
  readonly outcome: RunOutcome;
  readonly entries: number;
  readonly durationMs?: number;
}

/** Output streams a process can write to. */
export type IoStream = "stdout" | "stderr";

/**
 * The execution record for a run: the durable, replayable history. Backed by the telemetry read
 * facade. `replay()`/`timeline()`/`scrollback()`/`stream()` are available in the current slice; the
 * time-travel folds (`fileTreeAt`/`processTreeAt`) reject until their read models land.
 */
export interface RunRecord {
  readonly runId: string;
  /** Re-fold the full record into a scrubable replay (low-level: every timeline entry). */
  replay(options?: {
    readonly speed?: number;
    readonly onEntry?: (entry: TimelineEntry) => void;
  }): Promise<RunReplay>;
  /** The terminal commands the run executed — what the harness actually did, reconstructed. */
  commands(): Promise<readonly RunCommand[]>;
  /** A human-readable transcript: the commands and their outcomes, nicely laid out (no event noise). */
  transcript(): Promise<string>;
  /**
   * Subscribe to the live event stream while the run is in progress (poll-backed; SSE later). It
   * ends after the run reaches a terminal status and its last entries are read, or quietly when
   * `signal` aborts. With `timeoutMs` it throws `SealantTimeoutError` (`run_stream_timeout`) once
   * that long has passed with the run still going; without it there is no time limit.
   */
  stream(options?: {
    readonly from?: bigint;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }): AsyncIterable<TimelineEntry>;
  /** Iterate the full timeline as structured data. */
  timeline(options?: { readonly from?: bigint }): AsyncIterable<TimelineEntry>;
  /** Byte-exact scrollback for a process's output stream. */
  scrollback(processId: string, stream: IoStream): AsyncIterable<Uint8Array>;
  /** Provenance-honest loss report. */
  loss(): Promise<LossReport>;
  /** A compact summary of the run. */
  summary(): Promise<RunSummary>;
  /** File-tree snapshot at a point in time (Phase 1 — rejects until backed). */
  fileTreeAt(sequence: bigint): Promise<unknown>;
  /** Process-tree snapshot at a point in time (Phase 1 — rejects until backed). */
  processTreeAt(sequence: bigint): Promise<unknown>;
}

/** One unit of developer work: what it produced and how it happened. */
export interface Run {
  readonly id: string;
  /** Terminal result (settled once `run()` resolves). */
  readonly result: RunResult;
  /** The before/after of what changed. */
  readonly changes: RunChanges;
  /** Retained artifacts. */
  readonly artifacts: RunArtifacts;
  /** The execution record. */
  readonly record: RunRecord;
  /** Resolves once the run has terminally completed (no-op if already settled). */
  wait(options?: RunWaitOptions): Promise<Run>;
}

/** Lifecycle status of an interactive session. */
export type SessionStatus = "starting" | "running" | "exited" | "failed";

/** One recorded output chunk. `sequence` is the durable resume cursor. */
export interface SessionOutputChunk {
  readonly sequence: bigint;
  readonly data: Uint8Array;
  /**
   * Set when records before this one are gone: the records from `skippedFrom` up to before
   * `sequence` could not be sent (the run's record lost them, or the run's output budget withheld
   * their bytes), as the control plane said. Absent when it said none are.
   *
   * The session's last chunk has no bytes when output was skipped just before it ended: it says
   * only that the records from `skippedFrom` up to before `sequence` are gone.
   */
  readonly skippedFrom?: bigint;
}

/** A point-in-time report of an interactive session's lifecycle. */
export interface InteractiveSessionStatus {
  readonly status: SessionStatus;
  readonly exitCode?: number;
  readonly exitSignal?: number;
  /**
   * Highest recorded output sequence — resume a disconnected reader with
   * `output({ from: outputHighWater + 1n })` (or re-read from `0n` for full history).
   */
  readonly outputHighWater: bigint;
}

/**
 * An interactive PTY session over a live workspace. Sessions are DURABLE PLATFORM RESOURCES, not
 * client connections: the PTY keeps running when this handle (or the whole process) goes away, and
 * a session can be re-fetched by id from any workspace handle (`workspace.sessions.get(id)`) and
 * driven from there. Output is byte-exact, redacted, and sequence-keyed — `output({ from: 0n })`
 * after a reconnect replays the full recorded history and then live-tails.
 */
export interface InteractiveSession {
  readonly id: string;
  readonly workspaceId: string;
  /** The run recording this session — its record is the durable, replayable evidence. */
  readonly runId: string;
  /** Leader wiring: a pseudoterminal or plain stdio pipes. */
  readonly mode: SessionMode;
  /** Send input: keystrokes to a PTY, bytes to a pipe leader's stdin. Strings are UTF-8-encoded. */
  send(input: string | Uint8Array): Promise<void>;
  /**
   * Byte-exact output as a RESUMABLE stream: recorded history from `from` (inclusive; default the
   * beginning), then the live tail until the session settles. Each chunk carries its durable
   * sequence, so a disconnected consumer resumes with `from: lastChunk.sequence + 1n`.
   *
   * A stream connection that sends nothing (no output, no heartbeat) for `idleTimeoutMs` is taken
   * for dead, a half-open socket behind a proxy or a laptop that slept, and is reopened from the
   * next sequence. Default 45 s: three of the control plane's 15-second heartbeats.
   *
   * The stream throws a `SealantApiError` (code `SealantStreamRefusedError`) when the control plane
   * ends it for good: the access token it was opened with was revoked or expired (`reason`
   * `revoked`), or a reconnect is refused with a status asking again cannot change (401, 403,
   * 404, …).
   */
  output(options?: {
    readonly from?: bigint;
    readonly signal?: AbortSignal;
    readonly idleTimeoutMs?: number;
  }): AsyncIterable<SessionOutputChunk>;
  /** Resize the PTY. Rejected for `pipe` sessions, which have no terminal. */
  resize(cols: number, rows: number): Promise<void>;
  /** Deliver a POSIX signal to the session's process (e.g. 2 = SIGINT). */
  signal(signal: number): Promise<void>;
  /** Current lifecycle + the output high-water mark (the resume cursor). */
  status(): Promise<InteractiveSessionStatus>;
  /** Close the PTY (hang up the terminal). Resolves once the session settles. */
  close(): Promise<void>;
  /**
   * THE DATA PLANE for interactive terminals: one held WebSocket carrying
   * input, output, and resize — auth once at connect, no per-keystroke
   * requests. Output replays byte-exact from `from` and then live-tails.
   * `send`/`resize`/`signal`/`output` above remain the request/response
   * control-plane verbs; a terminal UI should attach instead.
   */
  attach(options?: SessionAttachOptions): Promise<SessionAttachment>;
}

/** Options for {@link InteractiveSession.attach}. */
export interface SessionAttachOptions {
  /** Replay output from this journal sequence (inclusive; default `0n` = full history). */
  readonly from?: bigint;
  /**
   * Cuts in a row, each before a record arrived, after which the attachment gives up and `output`
   * throws a `SealantApiError` whose `reason` is `disconnected`. Default 8, about 16 seconds of
   * backoff. `Infinity` keeps reopening every 5 seconds or so until `close()`.
   */
  readonly maxReconnects?: number;
}

/** How a session ended: the control plane's `end` frame. */
export interface SessionExit {
  readonly status: "exited" | "failed";
  readonly exitCode?: number;
  /** The signal that ended the leader, when one did. */
  readonly exitSignal?: number;
}

/**
 * A live attachment to a `pty` or `pipe` session: one WebSocket, held until `close()` or the
 * session ends. A socket closed without the session's end (a deploy, a dropped connection) is
 * reopened from the record after the last one received, so `output` carries every record once, in
 * order; input sent meanwhile is delivered once it is back.
 */
export interface SessionAttachment {
  /** Input onto the held socket: keystrokes for a `pty` session, stdin for a `pipe` one. In order. */
  send(input: string | Uint8Array): void;
  /** Resize the PTY over the held socket (a `pipe` session has none). */
  resize(cols: number, rows: number): void;
  /** Deliver a POSIX signal to the session's leader (e.g. 2 = SIGINT) over the held socket. */
  signal(signal: number): void;
  /** Output bytes: recorded replay from `from`, then live, until the session ends or `close()`. */
  readonly output: AsyncIterable<Uint8Array>;
  /** Resolves when the attachment ends: session settled (`"end"`) or the socket closed. */
  readonly closed: Promise<"end" | "closed">;
  /** How the session ended, or `null` when the attachment ended first. */
  readonly exit: Promise<SessionExit | null>;
  /** Drop the attachment (the session keeps running). */
  close(): void;
}

/** Interactive sessions of one workspace: open new ones, reattach to existing ones. */
export interface WorkspaceSessions {
  /**
   * Opens a PTY session running `argv`. argv[0] is the program, non-empty and trimmed; the rest are
   * its arguments, passed as an argv array (never through a shell) and taken as any string: empty,
   * whitespace-led or multi-line. At most 64 words, 131,071 bytes each and 1 MiB in all (UTF-8
   * bytes), no NUL byte and no lone surrogate (`sessionArgvIssue` and `SESSION_ARGV_MAX_*` in
   * `@sealant/api-contracts`). An argv the rule refuses throws `SealantError` `invalid_argv` before
   * anything is sent; a control plane's refusal is `SealantApiError` `RequestRefusedError` with
   * its reason.
   */
  open(argv: readonly string[], options?: SessionOptions): Promise<InteractiveSession>;
  /** Reattach to a session by id — works from ANY handle, not just the creating one. */
  get(sessionId: string): Promise<InteractiveSession>;
  /** Sessions of this workspace, newest first. */
  list(): Promise<readonly InteractiveSession[]>;
}

// ---------------------------------------------------------------------------------------------
// Access tokens — scoped credentials for the session surface
// ---------------------------------------------------------------------------------------------

/**
 * Scopes for the session surface: `session:read` (stream/status/output), `session:input`
 * (input/resize/signal), `workspace:exec` (open sessions/terminals, exec). A client holding only
 * `session:read` can stream output but is rejected for input and exec.
 */
export type AccessTokenScope = "session:read" | "session:input" | "workspace:exec";

export interface CreateAccessTokenOptions {
  readonly scopes: readonly AccessTokenScope[];
  readonly name?: string;
  /** Narrow the token to one workspace. */
  readonly workspaceId?: string;
  /** Time-to-live, e.g. `"15m"`, `"2h"`. Omitted = no expiry. */
  readonly ttl?: string;
}

export interface CreatedAccessToken {
  readonly tokenId: string;
  /** The bearer secret — shown exactly once, never retrievable again. Use it as `apiKey`. */
  readonly token: string;
  readonly scopes: readonly AccessTokenScope[];
  readonly workspaceId?: string;
  readonly expiresAt?: string;
}

/** Mint scoped bearer tokens (e.g. for a mobile pairing flow's per-scope grants). */
export interface AccessTokensNamespace {
  create(options: CreateAccessTokenOptions): Promise<CreatedAccessToken>;
}

// ---------------------------------------------------------------------------------------------
// Inference on connected accounts
// ---------------------------------------------------------------------------------------------

/**
 * Connected-account selection for inference — the same reference shape as workspace creation,
 * minus GitHub (not a model provider). `true` means "my default account"; a string names one.
 * Selecting both providers in one exchange is ambiguous and rejected; a profile-only selection
 * prefers the profile's claude binding and falls back to its codex binding. SECURITY: only
 * account references cross this surface — never token material.
 */
export interface InferenceCredentialsOptions {
  /**
   * Profile id whose binding applies when no account is set explicitly: its claude one, else codex,
   * else antigravity.
   */
  readonly profile?: string;
  /** `true` for the caller's default claude account, or a string naming a specific one. */
  readonly claude?: boolean | string;
  /**
   * `true` for the caller's default codex account, or a string naming a specific one. Codex
   * exchanges are tool-less today: caller-defined `tools` are rejected, and the exchange settles
   * in a single turn.
   */
  readonly codex?: boolean | string;
  /**
   * `true` for the caller's default antigravity account, or a string naming a specific one. Like
   * codex, antigravity exchanges are tool-less: caller-defined `tools` are rejected, and the
   * exchange settles in a single turn. Set at most one of `claude`, `codex` and `antigravity`.
   * Needs `features().inferenceAntigravity`; without it nothing is sent.
   */
  readonly antigravity?: boolean | string;
}

/** A caller-defined tool the model may call. `inputSchema` is a JSON Schema object, verbatim. */
export interface InferenceToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: unknown;
}

/** A tool call the model made. Execute it YOUR side, then respond with an `InferenceToolResult`. */
export interface InferenceToolCall {
  readonly toolCallId: string;
  readonly name: string;
  readonly input: unknown;
}

/** Your result for one tool call, keyed by its `toolCallId`. */
export interface InferenceToolResult {
  readonly toolCallId: string;
  readonly content: string;
  readonly isError?: boolean;
}

/** The assistant turn: the final text (with parsed `json` when requested) or pending tool calls. */
export type InferenceTurn =
  | { readonly type: "text"; readonly text: string; readonly json?: unknown }
  | { readonly type: "toolCalls"; readonly calls: readonly InferenceToolCall[] };

export interface InferenceUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * The login an exchange runs on, fixed when it starts: every continuation runs on it, even after
 * the account is reconnected. `revision` is the account's credential revision at the start.
 */
export interface InferenceReceipt {
  readonly accountId: string;
  readonly revision: number;
  readonly login: "subscription" | "api-key";
}

export interface InferenceResponse {
  /** Continuation handle for the tool loop (held in memory server-side; expires after idle). */
  readonly sessionId: string;
  readonly turn: InferenceTurn;
  /** Usage for the exchange, present on the final text turn. */
  readonly usage?: InferenceUsage;
  /** The exchange's login; absent from a control plane without `features().inferenceAllowedLogin`. */
  readonly receipt?: InferenceReceipt;
}

/** Starts a new inference exchange on a connected account. */
export interface InferenceRespondOptions {
  readonly prompt: string;
  readonly system?: string;
  readonly model?: string;
  /** Upper bound on agentic turns within the exchange (server default 16). */
  readonly maxTurns?: number;
  readonly tools?: readonly InferenceToolDefinition[];
  /** Structured output: reply as JSON (schema-constrained when `schema` is given). */
  readonly responseFormat?: { readonly type: "json"; readonly schema?: unknown };
  readonly credentials: InferenceCredentialsOptions;
  /**
   * `subscription` refuses an account holding an API key before the provider is asked (a
   * `SealantApiError` with `reason` `login-not-allowed`); `any`, the default, runs on either.
   * `subscription` needs `features().inferenceAllowedLogin`; without it nothing is sent.
   */
  readonly allowedLogin?: "subscription" | "any";
}

/** Continues an exchange by posting the results of the previous turn's tool calls. */
export interface InferenceContinueOptions {
  readonly sessionId: string;
  readonly toolResults: readonly InferenceToolResult[];
}

/**
 * Inference on connected accounts. The model call runs SERVER-SIDE through the official agent SDKs
 * on the resolved account's credential (never raw model-API calls); the tool loop is CALLER-
 * EXECUTED — a `toolCalls` turn parks server-side until you `respond()` with the results:
 *
 *   let response = await sealant.inference.respond({ prompt, tools, credentials: { claude: true } })
 *   while (response.turn.type === "toolCalls") {
 *     const toolResults = await runTools(response.turn.calls)
 *     response = await sealant.inference.respond({ sessionId: response.sessionId, toolResults })
 *   }
 *   response.turn.text
 */
export interface InferenceNamespace {
  respond(options: InferenceRespondOptions | InferenceContinueOptions): Promise<InferenceResponse>;
}

// ---------------------------------------------------------------------------------------------
// Users (service principals acting on behalf of their own users)
// ---------------------------------------------------------------------------------------------

export interface SealantUser {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly createdAt: string;
}

export interface EnsureUserOptions {
  readonly email: string;
  readonly name: string;
  /** Caller-chosen id for a NEW user; ignored when the email already exists. */
  readonly userId?: string;
}

export interface EnsuredUser extends SealantUser {
  /** True when this call created the user. */
  readonly created: boolean;
}

/**
 * Identity rows for products that own their own login. `ensure` is idempotent on email: call it on
 * every sign-in and build the per-user client with the returned `userId` as `ownerUserId`.
 */
/**
 * The person a user is (Mend ADR 0016): their id in a capture owner map, their uid (40001–49999)
 * and their home, under the deployment's homes root.
 */
export interface UserPerson {
  readonly id: string;
  readonly uid: number;
  readonly home: string;
}

export interface UsersNamespace {
  ensure(options: EnsureUserOptions): Promise<EnsuredUser>;
  get(userId: string): Promise<SealantUser>;
  /**
   * Binds the user to a person, once (what `create({ sshAsOwner })` checks a create against). The
   * same values again answer `created: false`; another person for the user, or a person id or uid
   * another user holds, rejects (409, `reason` `person-binding-differs` or `person-taken`) and
   * changes nothing. Needs a service key and `features().personBinding`.
   */
  bindPerson(
    userId: string,
    person: UserPerson,
  ): Promise<{ readonly userId: string; readonly person: UserPerson; readonly created: boolean }>;
}

// ---------------------------------------------------------------------------------------------
// Boat accounts (the control plane's stored Boat API keys)
// ---------------------------------------------------------------------------------------------

/** A stored Boat account as every surface sees it: NEVER its key. */
export interface BoatAccount {
  readonly boatAccountId: string;
  readonly label: string;
  /** `active`: workspaces may run in it. `removing`: its removal was asked; none may. */
  readonly state: "active" | "removing";
  readonly createdAt: string;
  /** When its key was last replaced; null while it has the key it was created with. */
  readonly keyRotatedAt: string | null;
  /**
   * The Boat organization the account bills, named on every request (an organization's id, or
   * `personal`); null: none named, so a personal key bills its active wallet. `report.billing`
   * says the same in words, and `report.wallets` lists what `setOrganization` can name.
   */
  readonly organization: string | null;
  /** What the account made in Boat that the control plane cannot reach (`BoatUnreachable`). */
  readonly unreachable: BoatUnreachable | null;
  /**
   * What the last check observed of the key, and when (`report.observedAt`); null until checked.
   * Each fact is `observed: true` with its value, or `observed: false` with Boat's reason.
   */
  readonly report: BoatKeyReport | null;
  /**
   * The account's last full check (`prove`), with when it finished; null until it is proven. Only
   * `list()` fills it; the other calls answer null.
   */
  readonly lastProof: BoatKeyProof | null;
}

/**
 * The control plane's own Boat key (its environment's), which workspaces run in when they name no
 * account: never the key, only its last report. Not in `list()`; it cannot be rotated or removed
 * through the API.
 */
export interface BoatInstallKey {
  readonly label: string;
  /** What the last check observed of the key, and when; null until it is checked. */
  readonly report: BoatKeyReport | null;
  /** What the key made in Boat that the control plane cannot reach; absent or null: nothing. */
  readonly unreachable?: BoatUnreachable | null | undefined;
}

/**
 * What a key's account made in Boat before the control plane recorded wallets, that it cannot
 * reach: Boat did not find it, and that does not prove it gone (a key without `account.read`
 * cannot list the wallets it can bill). What Boat's answers prove gone is recorded removed and not
 * listed here. It stays recorded, is never used or removed by the control plane, and holds nothing
 * up; look for it in Boat, in each organization the key's account has been in.
 */
export interface BoatUnreachable {
  /** Saved images, by snapshot name (Saved snapshots in Boat). */
  readonly savedImages: readonly string[];
  /** Runs whose VM it was, by run id: each ended as gone. */
  readonly runs?: readonly string[] | undefined;
  /** Image builds, by publication id: abandoned, and built again where the key bills now. */
  readonly builds?: readonly string[] | undefined;
}

/**
 * The Boat accounts the control plane keeps beside its default one (its env key), each with its
 * own Boat API key: a workspace created with `boatAccountId` runs its VMs in, and bills them to,
 * that account. Install-scoped: needs a service key. A key goes in and never comes out.
 */
export interface BoatAccountsNamespace {
  /**
   * Stores a Boat account. The key (whitespace around it trimmed) is checked with Boat by
   * read-only calls first: a key Boat refuses rejects with a `SealantApiError` (422, `reason`
   * `boat-key-refused`, Boat's reason in `boat`), one that lacks permissions sealant needs with
   * `boat-key-missing-permissions` (`missingPermissions`, `boatKeyReport`), and
   * `boat-key-unverified` when Boat did not answer; nothing is stored. No error names the key.
   */
  create(options: {
    readonly label: string;
    readonly apiKey: string;
    /**
     * For a personal key: the Boat organization to bill (its id or name). sealant stores it and
     * names it on every request for the account, so billing never follows the key's active wallet.
     */
    readonly organization?: string;
  }): Promise<BoatAccount>;
  /** Every stored account not removed, oldest first. */
  list(): Promise<readonly BoatAccount[]>;
  /**
   * Points an account with a personal key at another wallet, without its key: an organization's
   * id (or name) from `report.wallets`, or `personal` for the key's own Boat account. Every
   * personal key is pinned (at `create`, to the wallet it bills then unless one is named), so
   * `null` is refused (400): there is no unpin. The key is checked with Boat under the new wallet
   * first.
   *
   * What the account made in Boat stays recorded in the wallet it was made in, and every request
   * about it names that wallet. So the call waits for nothing: it names the new wallet at once,
   * running workspaces, builds and checks go on in their own wallets, the next launch builds its
   * image in the new wallet, and the images made in the old one are removed there by the control
   * plane. An account connected before accounts were pinned is pinned by it too. An organization's Boat key rejects (409, `boat-key-organization`): it bills its own
   * organization only. A wallet the key cannot bill rejects (400). The control plane's own key is
   * set in its environment (`SEALANT_BOAT_ORGANIZATION`; 409, `boat-account-environment`).
   */
  setOrganization(boatAccountId: string, organization: string | null): Promise<BoatAccount>;
  /**
   * Replaces the account's key. The new key must see every VM the account runs and every saved
   * image its launches use, or the call rejects (409, `reason` `boat-key-cannot-see`) and nothing
   * changes. Running workspaces stay in the account and use the new key from then on.
   */
  rotateKey(boatAccountId: string, apiKey: string): Promise<BoatAccount>;
  /**
   * Checks a stored account's key with Boat again (read-only) and answers the new report. A key
   * Boat now refuses is reported, not refused; Boat not answering, or asking to wait, rejects
   * (422, `reason` `boat-key-unverified`) and keeps the last report.
   */
  check(boatAccountId: string): Promise<BoatAccount>;
  /**
   * A full check of a stored account's key: the control plane starts the smallest VM in the
   * account, runs a command, publishes a port and saves a snapshot, then deletes the snapshot and
   * the VM, and answers each step as `passed`, `refused` (with Boat's reason in `boat`),
   * `no-answer` or `not-reached`. It uses one VM start (`starts`) and says what Boat may still hold
   * of it (`leftBehind`: `removalConfirmed` false means the control plane's sweep still owns what is
   * left, named by `vm` and `snapshot` where known). It never leaves a VM or a snapshot behind for
   * good. A second check, `rotateKey` and `remove` of the account reject (`reason`
   * `boat-proof-running`, the message naming what is left) while one runs or its leftovers are
   * being removed. It takes a minute or more.
   */
  prove(boatAccountId: string): Promise<BoatKeyProof>;
  /** The control plane's own Boat key's last report (`BoatInstallKey`). */
  installKey(): Promise<BoatInstallKey>;
  /** Checks the control plane's own Boat key with Boat now, as `check` does a stored one. */
  checkInstallKey(): Promise<BoatInstallKey>;
  /**
   * Removes the account. Rejects (409, `reason` `boat-account-in-use`, with the count in the
   * message) while it has workspaces whose VMs Boat may still hold, or an image build in flight.
   * Otherwise it answers `state: "removing"`: no new workspace runs in it, and the control plane
   * deletes the saved images it built in the account before the account is gone from `list()`.
   */
  remove(boatAccountId: string): Promise<BoatAccount>;
}

// ---------------------------------------------------------------------------------------------
// Connected accounts
// ---------------------------------------------------------------------------------------------

export type ConnectedAccountProvider =
  | "claude"
  | "codex"
  | "github"
  | "antigravity"
  | "pi"
  | "opencode";
export type ConnectedAccountStatus = "active" | "invalid" | "archived";

/** A connected account as every surface sees it — NEVER carries secret material. */
/**
 * What the control plane observed about a credential's life. Null means nothing was observed: a
 * setup token has no expiry, an account connected before this shipped has no stored one, and an
 * account never swept has no refresh outcome. Read it to report freshness; never to decide that a
 * credential works, which only using it establishes.
 */
export interface ConnectedAccountCredential {
  readonly accessExpiresAt: string | null;
  readonly refreshExpiresAt: string | null;
  readonly lastRefreshAt: string | null;
  readonly lastRefreshOutcome: "refreshed" | "fresh" | "failed" | null;
}

export type { ConnectedAccountLogin, ConnectedAccountLoginClass, EndpointUrl };

export interface ConnectedAccount {
  readonly connectedAccountId: string;
  readonly ownerUserId: string;
  readonly provider: ConnectedAccountProvider;
  readonly name: string;
  /**
   * Provider-shaped payload kind: oauth-token | credentials-json | auth-json | gh-cli-token |
   * api-key | antigravity-token | pi-auth-json | opencode-auth-json.
   */
  readonly kind: string;
  readonly status: ConnectedAccountStatus;
  /** Non-secret display data (token suffix, codex account email, github login + scopes). */
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly connectedAt: string;
  readonly updatedAt: string;
  readonly lastUsedAt: string | null;
  readonly lastSyncedAt: string | null;
  readonly credential: ConnectedAccountCredential;
  /**
   * Whether this is the owner's default for its provider, the one `true` selects. From a control
   * plane without `connectedAccountDefaults`: whether it is named `default`.
   */
  readonly isDefault: boolean;
  /**
   * Which credential the account holds; it moves on whenever different bytes are stored. Absent
   * from a control plane without `connectedAccountDefaults`.
   */
  readonly credentialRevision?: number;
  /** The login class of an agent account. Absent from an older control plane. */
  readonly login?: ConnectedAccountLogin;
}

/** The owner's accounts, and whether they ever connected an API key. */
export interface ConnectedAccountList {
  readonly accounts: readonly ConnectedAccount[];
  /**
   * Whether the owner ever connected an API key, archived ones included. Absent from a control
   * plane that does not report it.
   */
  readonly hasApiKeyHistory?: boolean;
}

interface ConnectConnectedAccountBase {
  readonly provider: ConnectedAccountProvider;
  /**
   * Provider-shaped plaintext, passed through and sealed server-side: a Claude setup token, API key
   * or verbatim `.credentials.json`, a verbatim Codex `auth.json` or an OpenAI API key, an Antigravity
   * OAuth file, or a GitHub token. For pi and OpenCode send an auth.json with only the
   * `openai-codex` or `openai` OAuth entry respectively. Never logged.
   */
  readonly secret: string;
  /**
   * For agent accounts, the login class `secret` must be. A secret of the other class is refused
   * before anything is stored. Needs `features().connectedAccountLoginClass`.
   */
  readonly login?: ConnectedAccountLoginClass;
  /**
   * Make the connected account the owner's default for the provider. A first account is the default
   * without it. Needs `features().connectedAccountDefaults`.
   */
  readonly makeDefault?: boolean;
  /**
   * Claude and Codex API keys: the base URL of a compatible endpoint to send this login's requests
   * to, such as a company gateway. An absolute `http:` or `https:` URL with no user name, password,
   * query string or fragment; a trailing slash is dropped. With one, `secret` may be any key without
   * spaces. Refused with any other login. A reconnect without it removes the endpoint. Needs
   * `features().connectedAccountEndpoints`.
   */
  readonly endpoint?: string;
}

/**
 * Which account a connect writes. A person's first account for a provider is named `default`
 * whatever `name` says. After that, `name` replaces the account of that name or makes a new one,
 * and `name: "default"` replaces the chosen default. With neither `name` nor `accountId` (or
 * `default` while none is chosen), the only account of the secret's login class is replaced, so a
 * key never replaces a subscription; with none of that class a new one is made (named `api-key` or
 * `subscription`), and with several the call fails with `reason` `connected-account-ambiguous` and
 * the candidates in `candidateAccountIds`.
 */
export type ConnectConnectedAccountOptions = ConnectConnectedAccountBase &
  (
    | { readonly name?: string; readonly accountId?: never }
    | {
        /** Replace this account. Needs `features().connectedAccountDefaults`. */
        readonly accountId: string;
        readonly name?: never;
      }
  );

export interface SetDefaultConnectedAccountOptions {
  readonly provider: ConnectedAccountProvider;
  /** One of the owner's active accounts of `provider`. */
  readonly accountId: string;
}

export interface MarkConnectedAccountInvalidOptions {
  /**
   * The `credentialRevision` the refusal was seen on. Once the account holds a newer credential,
   * nothing is marked and the outcome is `superseded`. Needs `features().connectedAccountDefaults`.
   */
  readonly revision?: number;
}

export interface MarkConnectedAccountInvalidResult {
  /** `marked`: the account is now invalid. `superseded`: a newer credential, left as it was. */
  readonly outcome: "marked" | "superseded";
  readonly account: ConnectedAccount;
}

/**
 * The owner's connected provider accounts. Reconnecting swaps the sealed credential in place.
 * Secrets flow one way — in; no call returns them.
 */
export interface ConnectedAccountsNamespace {
  list(): Promise<readonly ConnectedAccount[]>;
  /** The same accounts as `list`, with whether the owner ever connected an API key. */
  listWithHistory(): Promise<ConnectedAccountList>;
  connect(options: ConnectConnectedAccountOptions): Promise<ConnectedAccount>;
  /**
   * Soft-archives the account; uniform not-found for "does not exist" and "not yours". Archiving
   * the default leaves the owner without one for that provider: no other account is chosen.
   */
  disconnect(connectedAccountId: string): Promise<ConnectedAccount>;
  /**
   * Make the account the owner's default for its provider, the one `true` selects. An invalid
   * account is refused (`reason` `connected-account-invalid`). Choosing the default again changes
   * nothing. Needs `features().connectedAccountDefaults`.
   */
  setDefault(options: SetDefaultConnectedAccountOptions): Promise<ConnectedAccount>;
  /** Report that the provider refused the account's credential, so surfaces ask to reconnect it. */
  markInvalid(
    connectedAccountId: string,
    options?: MarkConnectedAccountInvalidOptions,
  ): Promise<MarkConnectedAccountInvalidResult>;
}

// ---------------------------------------------------------------------------------------------
// Workspace SSH (how an editor or plain `ssh` reaches a workspace through the gateway)
// ---------------------------------------------------------------------------------------------

/** Connect coordinates for the deployment's workspace SSH gateway. */
export interface WorkspaceSshInfo {
  readonly host: string;
  readonly port: number;
  /** The SSH username is `<usernamePrefix>-<workspaceId>`; the key names the account. */
  readonly usernamePrefix: string;
}

/**
 * Where workspace SSH connects for this deployment. Consumers build the destination
 * `<usernamePrefix>-<workspaceId>@<host>:<port>` themselves — nothing here is secret; the
 * gateway authorizes each connection from the offered key's owning account.
 */
export interface WorkspaceSshNamespace {
  /** Gateway connect coordinates, or null when the deployment exposes no workspace SSH gateway. */
  info(): Promise<WorkspaceSshInfo | null>;
}

/** A registered SSH public key as every surface sees it — never carries the key material back. */
export interface SshKey {
  readonly sshKeyId: string;
  readonly ownerUserId: string;
  readonly name: string;
  readonly algorithm: string;
  readonly fingerprint: string;
  readonly createdAt: string;
}

export interface EnsureSshKeyOptions {
  /** Raw `<algorithm> <base64> [comment]` line; normalized and fingerprinted server-side. */
  readonly publicKey: string;
  /** Display name; defaults to the key comment, else `<algorithm> <fingerprint prefix>`. */
  readonly name?: string;
}

/**
 * The owner's SSH public keys — what the workspace SSH gateway resolves a connection to.
 * `ensure` is idempotent per owner: re-offering the same key returns the existing row; a key
 * active on another account is refused (active fingerprints are globally unique).
 */
export interface SshKeysNamespace {
  ensure(options: EnsureSshKeyOptions): Promise<SshKey>;
  list(): Promise<readonly SshKey[]>;
  /** Archives the key; the gateway stops resolving it. */
  remove(sshKeyId: string): Promise<SshKey>;
}
