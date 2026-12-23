import { CONTROL_SCOPE_PROBLEMS, controlScopeProblem } from "@sealant/api-contracts/control-scope";
import {
  workspaceBindSchema,
  ociPublicationSchema,
  microvmPublicationSchema,
  nativePublicationSchema,
  boatAdmissionPinsSchema,
  type WorkspacePublication,
  type OciPublication,
  type MicrovmPublication,
  networkPolicyRefusal,
  newWorkspaceSchema,
  runtimeAdapterIdSchema,
  wantsExecutorSockets,
} from "@sealant/validators";
import {
  IsoDateTimeWithOffset,
  NonEmpty,
  StrictStruct,
  TrimmedNonEmpty,
} from "@sealant/validators/schema";
import { Effect, Schema, type Scope } from "effect";

import { daemonTelemetrySchema } from "./daemon-telemetry.js";
import type { EgressProxyLaunch } from "./egress-proxy-types.js";
import type { RuntimeAdapterLaunchHooks, RuntimeLaunchIdentity } from "./launch-retention.js";
import type { RuntimeAdapterError } from "./runtime-call.js";

export const runtimeAdapterBlueprintSchema = newWorkspaceSchema;

// The id list lives in @sealant/validators (the one home); re-exported here so runtime code
// keeps importing it from the adapter seam.
export { runtimeAdapterIdSchema, runtimeAdapterIds } from "@sealant/validators";

export const runtimeAdapterSupportFailureReasonSchema = Schema.Literals([
  "unsupported-runtime",
  "unsupported-access-mode",
  "unsupported-runtime-requirement",
  "adapter-unavailable",
  "runtime-os-unsupported",
  "runtime-requirement-unsupported",
  "workspace-docker-unsupported",
  /**
   * Boat on a deployment with no resource gateway: it launches only workspaces created never to
   * be linked to resources (`runtime.resources: "none"`).
   */
  "gateway-unavailable",
]);

export const runtimeAdapterSupportSchema = Schema.Union([
  StrictStruct({
    supported: Schema.Literal(true),
  }),
  StrictStruct({
    supported: Schema.Literal(false),
    reason: runtimeAdapterSupportFailureReasonSchema,
    message: TrimmedNonEmpty,
  }),
]);

export { publishedImageSchema } from "@sealant/validators";

export const workspaceCloneAuthSchema = Schema.Union([
  StrictStruct({
    type: Schema.Literal("none"),
  }),
  StrictStruct({
    type: Schema.Literal("file-ref"),
    path: TrimmedNonEmpty,
  }),
  StrictStruct({
    type: Schema.Literal("http-token"),
    username: TrimmedNonEmpty,
    token: TrimmedNonEmpty,
  }),
]);

export const runtimeAdapterSupportInputSchema = StrictStruct({
  blueprint: runtimeAdapterBlueprintSchema,
});

// Connected-account file injection (design doc §6): written AFTER the container is ready via
// `docker exec -i … base64 -d` with the content piped over stdin, so the bytes never appear in
// argv, image layers, or `docker inspect`. The path may contain `$HOME/…` — expansion happens
// inside the container shell.
export const credentialFileInjectionSchema = StrictStruct({
  path: TrimmedNonEmpty,
  contentBase64: NonEmpty,
  mode: Schema.String.check(Schema.isPattern(/^[0-7]{3,4}$/)),
  /**
   * A launch's whole `credentialsHome` in one write (docs/connected-accounts-design.md §6d): `path`
   * is the home, `contentBase64` holds one base64 line per login, in `providers` order. The home is
   * made for `uid`:`gid` when missing, reached without a symbolic link, taken with `generation` as
   * its marker, and every file and directory made for it is the owner's.
   */
  home: Schema.optional(
    StrictStruct({
      uid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      gid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      generation: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/)),
      providers: Schema.Array(
        Schema.Literals(["claude", "codex", "github", "antigravity", "pi", "opencode"]),
      ).check(Schema.isMinLength(1)),
    }),
  ),
});

const runtimeLaunchFields = {
  blueprint: runtimeAdapterBlueprintSchema,
  /** Exact worker-resolved credential revisions for sealed native admission. */
  admissionPins: Schema.optional(boatAdmissionPinsSchema),

  workspaceCloneAuth: Schema.optional(workspaceCloneAuthSchema),
  // Connected-account env injections (e.g. CLAUDE_CODE_OAUTH_TOKEN); they join the existing `-e`
  // args, sharing the exposure profile of today's clone tokens (plaintext-argv hardening is a
  // tracked, pre-existing item).
  credentialEnv: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  credentialFiles: Schema.optional(Schema.Array(credentialFileInjectionSchema)),
  // TRANSIENT platform-owned launch environment resolved by the worker just before launch (today:
  // dotfiles clone auth, `SEALANT_DOTFILES_HTTP_*`). Deliberately NOT part of the blueprint: the
  // blueprint is the persisted restart source, and worker-resolved tokens must never be conflated
  // with either caller env field or written to a job/attempt payload. Emitted after every
  // blueprint env so it cannot be shadowed, before `credentialEnv`.
  platformEnv: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  // Host directory staged by the worker with manifest.json + *.tar.gz dotfiles archives. The
  // adapter bind-mounts it read-only and points SEALANT_DOTFILES_ARCHIVE_DIR at the mount so
  // `sealantd boot` applies the archives before the control socket binds.
  dotfilesArchiveDir: Schema.optional(TrimmedNonEmpty),
  // Host directory holding the worker-staged `env.json` for the transient secret channel. The
  // adapter bind-mounts it read-only at /run/sealant/secrets and points SEALANT_SECRET_ENV_FILE at
  // the file so `sealantd boot` merges the entries into every child environment and seeds its
  // redactor. The worker deletes the staged file once the workspace is ready.
  secretEnvDir: Schema.optional(TrimmedNonEmpty),
  // The run (workspace attempt) this launch belongs to. When present the docker adapter derives a
  // DETERMINISTIC per-run container name, so a redelivered/reaper-republished or concurrent launch
  // for the same run adopts the existing container instead of spawning a duplicate (#4 double-launch).
  runId: Schema.optional(TrimmedNonEmpty),
  /**
   * The launch identity the create named for this executor (cross-repo decisions 5 and 11): a
   * capture-sourced executor boots with it (`SEALANT_CAPTURE_LAUNCH_ID`), names it from its first
   * `plan.get`, and refuses a plan that answers another executor. Absent when the create named none.
   */
  launchId: Schema.optional(TrimmedNonEmpty),
  /**
   * The control scope the create named for this executor (`controlScope`): the subdirectory of
   * the control root it mounts at `/run/sealant`, where the caller has bound (or will bind)
   * `capture.sock` and `session.sock`. Absent: the executor's container name. Only a runtime that
   * `hasControlScopes` is handed one (`selectRuntimeAdapter`).
   */
  controlScope: Schema.optional(
    Schema.String.check(
      Schema.makeFilter(
        (scope) => controlScopeProblem(scope) === undefined || CONTROL_SCOPE_PROBLEMS.shape,
      ),
    ),
  ),
  /**
   * Unsealed, policy-validated secret env for runtimes that cannot take a host directory
   * (Kubernetes projects it as the boot secret file). Docker ignores it and uses `secretEnvDir`.
   */
  secretEnv: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** Labelling only (never a secret): the workspace this run belongs to. */
  workspaceId: Schema.optional(TrimmedNonEmpty),
  /**
   * The daemon's telemetry: the span that launched it, and where it reports (`daemon-telemetry.ts`).
   * Absent: the daemon starts its own trace, and exports nothing unless its image says otherwise.
   */
  telemetry: Schema.optional(daemonTelemetrySchema),
  /**
   * The workspace's live bindings (sealantd ADR-0014), re-supplied on every launch so a relaunch
   * boots with `/workspace/repo` (and any bindable mount) pointing where it did.
   */
  binds: Schema.optional(Schema.Array(workspaceBindSchema)),
  /** Labelling only: an opaque principal id, when safe to stamp on resources. */
  principalId: Schema.optional(TrimmedNonEmpty),
  /** Hot-pool skeletons may get a different PriorityClass. */
  pool: Schema.optional(Schema.Literals(["hot"])),
  /**
   * For a workspace behind its own egress proxy (a restricted policy, or any brokered secret):
   * how the worker records the run's proxy and builds its first policy. The CA's key and the
   * secrets' values stay behind its functions, never in the parsed input. A runtime that runs no proxy refuses such a workspace before launch.
   */
  egressProxy: Schema.optional(
    Schema.declare(
      (value: unknown): value is EgressProxyLaunch =>
        typeof value === "object" &&
        value !== null &&
        "prepare" in value &&
        typeof value.prepare === "function",
      { message: "egressProxy must carry prepare" },
    ),
  ),
};

/** Parse an OCI launch at the container adapter boundary. */
export const runtimeAdapterLaunchInputSchema = StrictStruct({
  ...runtimeLaunchFields,
  publication: ociPublicationSchema,
});
/** Parse a MicroVM launch at its provider adapter boundary. */
export const microvmLaunchInputSchema = StrictStruct({
  ...runtimeLaunchFields,
  publication: microvmPublicationSchema,
});
/** Native publications are parsed at the Boat adapter boundary. */
export const boatLaunchInputSchema = StrictStruct({
  ...runtimeLaunchFields,
  publication: nativePublicationSchema,
});

export const runtimeAdapterLaunchResultSchema = StrictStruct({
  adapter: runtimeAdapterIdSchema,
  resourceId: TrimmedNonEmpty,
  reference: TrimmedNonEmpty,
  status: Schema.Literals(["pending", "running", "ready"]),
  endpoint: Schema.optional(TrimmedNonEmpty),
  /**
   * ISO-8601 instant the runtime itself ends this executor, whatever anyone asks (a Lambda
   * MicroVM's maximum duration from its start). Absent where the runtime imposes no lifetime.
   * Recorded on the runtime instance and reported on the workspace, so a caller holding unsaved
   * work can drain before it.
   */
  deadline: Schema.optional(IsoDateTimeWithOffset),
  /** The control scope the executor mounted at `/run/sealant` (`RuntimeLaunchIdentity`). */
  controlScope: Schema.optional(TrimmedNonEmpty),
});

// Workspaces are ephemeral (built fresh from a published image), so stop = remove: there is no
// stopped-but-resumable container state to preserve. Stop is idempotent — a container that is
// already gone reports `not-found`, which callers treat as success.
export const runtimeAdapterStopInputSchema = StrictStruct({
  resourceId: TrimmedNonEmpty,
  reference: Schema.optional(TrimmedNonEmpty),
  /**
   * Confirmed-termination fencing (sealantd ADR-0015): skip the daemon's graceful window and
   * kill the runtime outright, so a replacement executor can claim the worktree knowing the old
   * one cannot write again. Absent = a planned stop, which lets the daemon flush first where the
   * runtime distinguishes the two (today: Cloudflare `stop()` versus `destroy()`).
   */
  fence: Schema.optional(Schema.Boolean),
  /**
   * Which part of the stop to do, sent only to a runtime that declares `keepsRemains`. `end` ends
   * the executor (the planned SIGTERM and its grace, or the fenced kill) and returns once nothing
   * of it runs any more, leaving its remains (the exited container's disk, its sidecar) in place;
   * `remove` takes the remains, idempotent over an executor already ended or gone. Absent: both,
   * as one call — the only form a runtime without remains ever receives. The worker's stop records
   * `stopped` between the two, so a stop is reported the moment the executor has ended, not after
   * its disk is removed too (4 s of every Stop on Docker, 2026-10-03).
   */
  phase: Schema.optional(Schema.Literals(["end", "remove"])),
  /** Persisted workspace owner id, required by owner-scoped runtimes such as `paired-node`. */
  ownerUserId: Schema.optional(TrimmedNonEmpty),
});

export const runtimeAdapterStopResultSchema = StrictStruct({
  adapter: runtimeAdapterIdSchema,
  resourceId: TrimmedNonEmpty,
  outcome: Schema.Literals(["stopped", "not-found"]),
});

/**
 * What a runtime knows about a launched executor when asked (optional port method `inspect`).
 * Runtimes without an event stream (Lambda MicroVMs) answer this by polling their platform API;
 * the engine above uses it to notice an executor that ended without a stop and to schedule a
 * replacement before a platform-imposed lifetime cap.
 *
 * - `running`: the executor exists and has not ended. `startedAt` / `deadline` are ISO-8601
 *   instants and `maxDurationSeconds` the platform cap they derive from — all optional, present
 *   only where the runtime imposes a lifetime (a MicroVM ends at `startedAt + maxDuration`,
 *   suspended time included). `platformState` is the runtime's own word for the state (for logs
 *   and evidence; never branch on it — a suspended VM is still `running` here). `detail` reports
 *   a guest service that failed while the executor itself survived (a MicroVM's guest Docker):
 *   reported, never a reason to end the executor — its daemon, and the work on it, are intact.
 * - `exited`: the executor ended. `exitCode` where the runtime reports one (a container), `detail`
 *   the runtime's reason text when it has one. `platformEnded` says what the platform itself
 *   reports of the machine under it, where the two can differ (a MicroVM whose sealantd exited
 *   while the VM runs on with its disk): `true` the platform ended the machine (its disk is gone
 *   with it), `false` the machine is still up (only its daemon ended), absent the runtime does not
 *   separate them. `platformState` is the platform's own word, for reports.
 * - `missing`: the runtime no longer knows the resource at all.
 */
const runtimeAdapterRunningSchema = StrictStruct({
  state: Schema.Literal("running"),
  startedAt: Schema.optional(IsoDateTimeWithOffset),
  deadline: Schema.optional(IsoDateTimeWithOffset),
  maxDurationSeconds: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  platformState: Schema.optional(TrimmedNonEmpty),
  detail: Schema.optional(TrimmedNonEmpty),
});

const runtimeAdapterEndedSchema = Schema.Union([
  StrictStruct({
    state: Schema.Literal("exited"),
    exitCode: Schema.optional(Schema.Int),
    detail: Schema.optional(TrimmedNonEmpty),
    platformEnded: Schema.optional(Schema.Boolean),
    platformState: Schema.optional(TrimmedNonEmpty),
  }),
  StrictStruct({
    state: Schema.Literal("missing"),
    /** Why the runtime no longer knows it, where it can say. */
    detail: Schema.optional(TrimmedNonEmpty),
  }),
]);

export const runtimeAdapterInspectResultSchema = Schema.Union([
  runtimeAdapterRunningSchema,
  ...runtimeAdapterEndedSchema.members,
]);

export const runtimeAdapterInspectInputSchema = StrictStruct({
  resourceId: TrimmedNonEmpty,
  /** Persisted workspace owner id, required by owner-scoped runtimes such as `paired-node`. */
  ownerUserId: Schema.optional(TrimmedNonEmpty),
});

/** One exit observed by `watchExits`: the resource and what `inspect` last saw for it. */
export const runtimeAdapterExitEventSchema = StrictStruct({
  resourceId: TrimmedNonEmpty,
  result: runtimeAdapterEndedSchema,
});

export const parseRuntimeAdapterSupport = (input: unknown): RuntimeAdapterSupport => {
  return Schema.decodeUnknownSync(runtimeAdapterSupportSchema)(input);
};

export const parseRuntimeAdapterSupportInput = (input: unknown): RuntimeAdapterSupportInput => {
  return Schema.decodeUnknownSync(runtimeAdapterSupportInputSchema)(input);
};

export const parseRuntimeAdapterLaunchInput = (input: unknown): RuntimeAdapterLaunchInput => {
  return Schema.decodeUnknownSync(runtimeAdapterLaunchInputSchema)(input);
};

export const parseRuntimeAdapterLaunchResult = (input: unknown): RuntimeAdapterLaunchResult => {
  return Schema.decodeUnknownSync(runtimeAdapterLaunchResultSchema)(input);
};

export const parseRuntimeAdapterStopInput = (input: unknown): RuntimeAdapterStopInput => {
  return Schema.decodeUnknownSync(runtimeAdapterStopInputSchema)(input);
};

export const parseRuntimeAdapterStopResult = (input: unknown): RuntimeAdapterStopResult => {
  return Schema.decodeUnknownSync(runtimeAdapterStopResultSchema)(input);
};

export const parseRuntimeAdapterInspectResult = (input: unknown): RuntimeAdapterInspectResult => {
  return Schema.decodeUnknownSync(runtimeAdapterInspectResultSchema)(input);
};

export type RuntimeAdapterId = typeof runtimeAdapterIdSchema.Type;

export type RuntimeAdapterBlueprint = typeof runtimeAdapterBlueprintSchema.Type;

export type RuntimeAdapterSupportFailureReason =
  typeof runtimeAdapterSupportFailureReasonSchema.Type;

export type RuntimeAdapterSupport = typeof runtimeAdapterSupportSchema.Type;

export type RuntimeAdapterSupportInput = typeof runtimeAdapterSupportInputSchema.Type;

export type { PublishedImage } from "@sealant/validators";

export type WorkspaceCloneAuth = typeof workspaceCloneAuthSchema.Type;

export type CredentialFileInjection = typeof credentialFileInjectionSchema.Type;

/** Shared launch fields remain identical for every publication kind. */
export type RuntimeLaunch<P extends WorkspacePublication> = Omit<
  typeof runtimeAdapterLaunchInputSchema.Type,
  "publication"
> & { readonly publication: P };
export type RuntimeAdapterLaunchInput = RuntimeLaunch<OciPublication>;
export type MicrovmLaunchInput = RuntimeLaunch<MicrovmPublication>;
export const parseMicrovmLaunchInput = (input: unknown): MicrovmLaunchInput =>
  Schema.decodeUnknownSync(microvmLaunchInputSchema)(input);

export type RuntimeAdapterLaunchResult = typeof runtimeAdapterLaunchResultSchema.Type;

export type RuntimeAdapterStopInput = typeof runtimeAdapterStopInputSchema.Type;

export type RuntimeAdapterStopResult = typeof runtimeAdapterStopResultSchema.Type;

export type RuntimeAdapterInspectInput = typeof runtimeAdapterInspectInputSchema.Type;

export type RuntimeAdapterInspectResult = typeof runtimeAdapterInspectResultSchema.Type;

export type RuntimeAdapterExitEvent = typeof runtimeAdapterExitEventSchema.Type;

export interface RuntimeAdapterExitWatchInput {
  /**
   * Restrict the watch to these resources. Absent = every resource this adapter launched (the
   * worker's exit reconciler opens one watch per adapter for the life of the process, so the set
   * cannot be fixed up front). A runtime with no event stream and no cheap enumeration (MicroVM)
   * needs the list and reports nothing without one; the reconciler's poll still covers it.
   */
  readonly resourceIds?: readonly string[];
  /** Called at most once per resource, the first time it is seen `exited` or `missing`. */
  readonly onExit: (event: RuntimeAdapterExitEvent) => void;
  /**
   * A poll for one resource failed (`resourceId` names it) or the runtime's event stream dropped
   * (no resource; the adapter is already reconnecting). The watch keeps going either way.
   */
  readonly onError?: (error: unknown, resourceId?: string) => void;
}

/** A callback-driven exit watch; `close` stops it and releases its timer. Idempotent. */
export interface RuntimeAdapterExitWatch {
  readonly close: () => void;
}

/** Holds a callback-driven exit watch open for as long as the caller's scope lives. */
export const scopedExitWatch = (
  open: () => RuntimeAdapterExitWatch,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.asVoid(
    Effect.acquireRelease(Effect.sync(open), (watch) => Effect.sync(() => watch.close())),
  );

/** Which retained executor to recover (`RuntimeAdapter.recover`). */
export interface RuntimeAdapterRecoverInput {
  readonly resourceId: string;
  readonly reference?: string;
  /** The run the executor was launched for (a runtime that checks it, MicroVM). */
  readonly runId?: string;
  /** Persisted workspace owner id, required by owner-scoped runtimes such as `paired-node`. */
  readonly ownerUserId?: string;
  /**
   * The recovery boot's secret env (the capture token the executor was launched with), for a
   * runtime that hands it to the restarted daemon itself (MicroVM: pushed to its agent). Docker
   * reads it from the host directory the worker stages it into again.
   */
  readonly secretEnv?: Readonly<Record<string, string>>;
  /**
   * Whether the executor's daemon has sealantd's recovery boot, as its launch recorded it
   * (`daemon_recovery_boot`). Handed only to a runtime that declares `recoverAnswersUnstarted`,
   * which weighs it itself before it restarts anything: anything but `true` is not restarted.
   */
  readonly daemonRecoveryBoot?: boolean | null;
}

/**
 * What a recovery attempt did:
 *
 *  - `restarted`: the executor had ended and the runtime started it again ON ITS OWN DISK
 *    (Docker `docker start` of the kept container). sealantd boots, finds its staging at or past
 *    the head and resumes it without materializing over it; the caller then asks for a FINAL
 *    flush, which stops every writer the reboot started, snapshots both classes and ships.
 *  - `running`: it is running already; nothing was done (drain it).
 *  - `missing`: nothing of it is left to recover.
 *  - `nothing-to-save`: the recovery boot found nothing to save and exited without starting
 *    (sealantd exit 76, `EXIT_NOTHING_TO_SAVE`): the executor never materialized a capture —
 *    its worktree is absent or holds only the daemon's boot lock — and since capture starts
 *    before any user code, no user code ever ran on it. `detail` is the daemon's own words. The
 *    only evidence that lets an executor whose recovery never completed go; exit 75 stays kept.
 *  - `unsupported`: this runtime cannot restart an ended executor on its own disk; `detail`
 *    says why and what, if anything, can still be done by hand. The executor stays retained.
 */
export type RuntimeAdapterRecoverResult =
  | { readonly outcome: "restarted" | "running" | "missing" }
  | { readonly outcome: "unsupported" | "nothing-to-save"; readonly detail: string };

/** sealantd's exit when its recovery boot finds nothing to save (`EXIT_NOTHING_TO_SAVE`). */
export const SEALANTD_EXIT_NOTHING_TO_SAVE = 76;

/** The daemon's own line saying why there is nothing to save, from its output; else a summary. */
export const nothingToSaveDetail = (output: string | undefined): string => {
  const line = /sealantd boot: nothing to save[^\n]*/.exec(output ?? "")?.[0];
  return (
    line?.trim() ??
    "sealantd's recovery boot exited 76: nothing to save (the executor never materialized a capture)"
  );
};

/**
 * Mark an error from a removal call (`stop`) as the runtime's DEFINITIVE refusal (review 9 #5,
 * decision 27): the provider answered and did not act, or nothing was sent to it at all. Only
 * such a failure gives up a removal that was issued (`removeUnderDeletion`); any other failure —
 * a transport error after the request may have gone out, a timeout, an abort — is an outcome
 * nobody knows, and the removal stays issued and exclusionary until the runtime is inspected.
 */
export const removalRefused = <T extends Error>(error: T): T & { readonly removalRefused: true } =>
  Object.assign(error, { removalRefused: true as const });

/** Whether an error, or any error it was caused by, carries `marker`. */
const carriesMarker = (error: unknown, marker: "removalRefused" | "removalPending"): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (typeof current !== "object" || current === null) {
      return false;
    }
    // The markers are own properties (`Object.assign`), never inherited.
    if (Object.entries(current).some(([key, value]) => key === marker && value === true)) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
};

/** Whether an error (or any error it was caused by) is the runtime's definitive refusal. */
export const isRemovalRefusal = (error: unknown): boolean => carriesMarker(error, "removalRefused");

/**
 * Mark an error from a removal call (`stop`) as a removal the provider ACCEPTED and has not
 * finished: it answered, it is removing the executor, and it still has it. Not a refusal and not
 * an outcome nobody knows. The removal stays issued and exclusionary with its hold ended, exactly
 * as an unknown outcome does (`removeUnderDeletion`), but nothing is logged as an error, the stop
 * that made the call answers `draining`, and the next sweep asks the runtime again. Only a
 * runtime whose removal is asynchronous and unbounded uses it (Boat: its deletion operation still
 * reads `processing` when the call's wait runs out).
 */
export const removalPending = <T extends Error>(error: T): T & { readonly removalPending: true } =>
  Object.assign(error, { removalPending: true as const });

/** Whether an error (or any error it was caused by) is a removal accepted and not yet finished. */
export const isRemovalPending = (error: unknown): boolean => carriesMarker(error, "removalPending");

export interface RuntimeAdapter<P extends WorkspacePublication = OciPublication> {
  readonly id: RuntimeAdapterId;
  /**
   * Optional: the provider's own bound on a removal request (review 9 #5, decision 27): once this
   * long has passed since a removal was issued, nothing that removal sent can still act on the
   * runtime (the provider rejects the request or has settled it), so an executor the runtime still
   * has was not removed by it and never will be. An issued removal whose outcome is unknown and
   * whose evidence changed since is given up only past it. Absent: the runtime gives no such
   * bound, and such a removal stays issued (the executor kept, nothing observed or recovered)
   * until the runtime no longer has the executor or the evidence it was authorized on stands
   * again.
   */
  readonly removalFenceMs?: number;
  /**
   * Optional: an ended executor leaves remains on this runtime (Docker: the exited container's
   * disk, its sidecar and network) whose removal costs more than its end. The worker then stops it
   * in two phases (`RuntimeAdapterStopInput.phase`: `end`, the record, `remove`) and the exit
   * reconciler removes the remains of a `stopped` instance whose removal was never recorded. Absent
   * (Kubernetes, MicroVM, Cloudflare): one `stop` call, no phase, as always.
   */
  readonly keepsRemains?: boolean;
  /**
   * Optional: each executor of this runtime mounts its own control scope, a subdirectory of the
   * deployment's control root, at `/run/sealant` (Docker with `WORKSPACE_CONTROL_SOCKET_HOST_DIR`,
   * host-vm): a launch may name the scope (`controlScope`) and ask for the caller's channels in it
   * (`runtime.executorSockets`). Absent: neither, and a launch asking is never handed it.
   */
  readonly hasControlScopes?: boolean;
  /**
   * Optional: a stop of this runtime's executor is recorded on its runtime row (`stopReason`)
   * BEFORE its capture drain, as soon as the stop holds the run's drain claim, where every other
   * runtime records it only when the removal starts. For a runtime whose own launch and link
   * paths read the stop request as their fence (Boat: nothing is pushed to, and no resource link
   * is configured for, a run whose stop is requested), so those stop the moment a stop begins and
   * not a drain later. Absent: recorded at the removal, as always.
   */
  readonly stopRequestBeforeDrain?: boolean;
  /**
   * Optional: an executor this runtime positively no longer has, removed with nothing on record
   * that says its work was saved, is reported lost (the drain's `gone`), where every other runtime
   * reports the stop that found it (`stopped`). For a runtime whose executor's disk goes with the
   * executor and can be taken away under the control plane (Boat: the VM deleted at the provider):
   * a session that ended that way did not save its work, and its record must not say it stopped
   * cleanly. Absent: `stopped`, as always.
   */
  readonly reportsMissingAsLost?: boolean;
  /**
   * Optional: this runtime's `recover` can answer for an executor nothing was ever started on
   * (`nothing-to-save`, from its own records) without booting anything, and itself refuses to
   * restart a daemon that has no recovery boot or to boot one without its capture token. The
   * recovery sweep then asks it whatever the launch recorded of the daemon's build and whether or
   * not a capture token was kept, where every other runtime is asked only once both allow a
   * restart. For a runtime whose failed launches leave an executor that never ran a daemon (Boat:
   * a VM no launch was pushed to), which would otherwise be kept for a restart it never needs.
   * Absent: asked only when a restart is possible, as always.
   */
  readonly recoverAnswersUnstarted?: boolean;

  supports(input: RuntimeAdapterSupportInput): RuntimeAdapterSupport;
  /**
   * Launch the executor. `hooks.onReady` runs once its daemon answers, before any later step; a
   * capture-sourced launch that fails after that keeps its executor and fails with a
   * `LaunchRetainedError` cause (`launch-retention.ts`). Interrupting it stops the wait for
   * readiness and starts no later step; what it already created stays, as a retained launch.
   */
  readonly launch: (
    input: RuntimeLaunch<P>,
    hooks?: RuntimeAdapterLaunchHooks,
  ) => Effect.Effect<RuntimeAdapterLaunchResult, RuntimeAdapterError>;
  /**
   * Remove the executor. Interrupting it stops the runtime work it started (a `docker` child is
   * killed, a platform request is aborted); so does every lifecycle call below.
   */
  readonly stop: (
    input: RuntimeAdapterStopInput,
  ) => Effect.Effect<RuntimeAdapterStopResult, RuntimeAdapterError>;
  /**
   * Optional: what the runtime knows about a launched executor right now. Adapters that cannot
   * answer cheaply leave it undefined; callers treat an absent method as "no liveness signal
   * from this runtime" rather than as `missing`.
   */
  readonly inspect?: (
    input: RuntimeAdapterInspectInput,
  ) => Effect.Effect<RuntimeAdapterInspectResult, RuntimeAdapterError>;
  /**
   * Optional: report when an executor ends, as the runtime announces it (`docker events`, a Pod
   * watch). Runtimes with no event stream poll `inspect` on their own cadence; the watch owns
   * that timer or connection for as long as the caller's scope lives, reconnecting on its own when
   * the stream drops; closing the scope stops it. A polling watch runs as a fiber of that scope, on
   * the caller's logger and tracer. Exits announced while a stream is down are not replayed — the
   * caller's poll is the convergence net.
   */
  watchExits?(input: RuntimeAdapterExitWatchInput): Effect.Effect<void, never, Scope.Scope>;
  /**
   * Optional: bring a RETAINED executor — kept because its disk holds work not confirmed saved —
   * back up on its own disk so its daemon can finish shipping (see
   * `RuntimeAdapterRecoverResult`). Absent = the runtime cannot; the executor stays retained.
   */
  readonly recover?: (
    input: RuntimeAdapterRecoverInput,
  ) => Effect.Effect<RuntimeAdapterRecoverResult, RuntimeAdapterError>;
  /**
   * Optional: stop what a RETAINED executor that ENDED no longer needs while it waits for its
   * recovery — never its disk. Docker: the workspace's Docker sidecar (`<name>-docker`, its own
   * dockerd), which otherwise runs on for as long as the executor is kept. Idempotent; answers
   * what it stopped (nothing, when there was nothing running beside the executor).
   */
  readonly parkRetained?: (
    input: RuntimeAdapterParkInput,
  ) => Effect.Effect<RuntimeAdapterParkResult, RuntimeAdapterError>;
  /**
   * Optional: the executor a launch of `runId` created, found by the identity the runtime gives
   * every executor of a run (Docker: the per-run container name) — for a launch whose worker was
   * lost between creating the executor and recording it. `undefined` = the runtime knows none;
   * a failed read fails (unknown is never taken for none). Absent = the runtime cannot tell.
   */
  readonly locate?: (input: {
    readonly runId: string;
    readonly ownerUserId?: string;
  }) => Effect.Effect<RuntimeLaunchIdentity | undefined, RuntimeAdapterError>;
}

export interface RuntimeAdapterParkInput {
  readonly resourceId: string;
  readonly reference?: string;
}

export interface RuntimeAdapterParkResult {
  /** What was stopped (e.g. the Docker sidecar's name); empty when nothing was running. */
  readonly stopped: readonly string[];
}

/**
 * What a request that requires a runtime family this deployment did not configure is answered with,
 * by the worker's selection and by the API where it knows first.
 */
export const unregisteredRuntimeRefusal = (family: RuntimeAdapterId) => ({
  code: "unsupported-runtime" as const,
  message: `No runtime adapter is registered for target.runtime.family '${family}'.`,
});

const createSelectionError = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });

const candidateAdapterIds = (
  blueprint: RuntimeAdapterBlueprint,
  defaultAdapterId: RuntimeAdapterId,
): Array<RuntimeAdapterId> => {
  const requested = blueprint.target.runtime.family;
  const mode = blueprint.target.runtime.mode;

  if (requested === "auto") {
    return [defaultAdapterId];
  }

  if (mode === "require") {
    return [requested];
  }

  return [...new Set([requested, defaultAdapterId])];
};

/** Lifecycle consumers cannot launch a publication of the wrong kind. */
export type RuntimeAdapterLifecycle = Omit<RuntimeAdapter<never>, "launch">;

export interface SelectRuntimeAdapterInput<A extends RuntimeAdapterLifecycle> {
  readonly blueprint: RuntimeAdapterBlueprint;
  readonly adapters: readonly A[];
  readonly defaultAdapterId: RuntimeAdapterId;
  /** The control scope the launch names (`RuntimeAdapterLaunchInput.controlScope`). */
  readonly controlScope?: string;
}

export interface RuntimeAdapterSelection<A extends RuntimeAdapterLifecycle> {
  readonly adapter: A;
  readonly adapterId: RuntimeAdapterId;
  /**
   * The blueprint to build and launch with: the one given, or, when a preferred runtime fell back
   * to another, the same blueprint targeting the runtime that took it. An adapter accepts only its
   * own family (or `auto`), so a fallback launched with the preferred family would be refused.
   */
  readonly blueprint: RuntimeAdapterBlueprint;
}

/** `blueprint` aimed at `adapterId` when it names another runtime family; `auto` stays `auto`. */
const targetingAdapter = (
  blueprint: RuntimeAdapterBlueprint,
  adapterId: RuntimeAdapterId,
): RuntimeAdapterBlueprint => {
  const family = blueprint.target.runtime.family;
  if (family === "auto" || family === adapterId) return blueprint;
  return {
    ...blueprint,
    target: { ...blueprint.target, runtime: { ...blueprint.target.runtime, family: adapterId } },
  };
};

const controlScopeRefusal = (
  adapter: RuntimeAdapterLifecycle,
  blueprint: RuntimeAdapterBlueprint,
  controlScope: string | undefined,
): RuntimeAdapterSupport | undefined => {
  if (adapter.hasControlScopes === true) return undefined;
  const asked = [
    ...(controlScope === undefined ? [] : ["controlScope"]),
    ...(wantsExecutorSockets(blueprint.runtime.executorSockets) ? ["runtime.executorSockets"] : []),
  ];
  if (asked.length === 0) return undefined;
  return {
    supported: false,
    reason: "runtime-requirement-unsupported",
    message: `The ${adapter.id} runtime gives its executors no control scope at /run/sealant, so it cannot take ${asked.join(" or ")}. Use the docker runtime with WORKSPACE_CONTROL_SOCKET_HOST_DIR set, or host-vm.`,
  };
};

export const selectRuntimeAdapter = <A extends RuntimeAdapterLifecycle>(
  input: SelectRuntimeAdapterInput<A>,
): RuntimeAdapterSelection<A> => {
  const supportInput = parseRuntimeAdapterSupportInput({
    blueprint: input.blueprint,
  });

  const attemptedIds = candidateAdapterIds(input.blueprint, input.defaultAdapterId);
  let firstSupportFailure: RuntimeAdapterSupport | undefined;

  for (const adapterId of attemptedIds) {
    const adapter = input.adapters.find((candidate) => candidate.id === adapterId);

    if (adapter === undefined) {
      continue;
    }

    // Fail closed before the adapter is asked (§8.3): a runtime that cannot enforce the
    // workspace's network policy never launches it, whatever its adapter knows of policies.
    const policyRefusal = networkPolicyRefusal(adapterId, supportInput.blueprint);
    if (policyRefusal !== undefined) {
      firstSupportFailure ??= {
        supported: false,
        reason: "runtime-requirement-unsupported",
        message: policyRefusal.message,
      };
      continue;
    }
    // Likewise a launch that names a control scope, or asks for the caller's channels in it: on a
    // runtime with none, the caller's sockets would never be reached.
    const scopeRefusal = controlScopeRefusal(adapter, supportInput.blueprint, input.controlScope);
    if (scopeRefusal !== undefined) {
      firstSupportFailure ??= scopeRefusal;
      continue;
    }

    // A fallback is asked, and launched, as its own runtime family.
    const blueprint = targetingAdapter(supportInput.blueprint, adapterId);
    const support = adapter.supports({ ...supportInput, blueprint });
    if (support.supported) {
      return {
        adapter,
        adapterId,
        blueprint,
      };
    }

    if (firstSupportFailure === undefined) {
      firstSupportFailure = support;
    }
  }

  const requestedRuntime = input.blueprint.target.runtime.family;
  const mode = input.blueprint.target.runtime.mode;

  if (firstSupportFailure !== undefined && !firstSupportFailure.supported) {
    throw createSelectionError(firstSupportFailure.reason, firstSupportFailure.message);
  }

  if (requestedRuntime !== "auto" && mode === "require") {
    const refusal = unregisteredRuntimeRefusal(requestedRuntime);
    throw createSelectionError(refusal.code, refusal.message);
  }

  throw createSelectionError(
    "unsupported-runtime",
    `No runtime adapter is available for the requested runtime preference. Attempted: ${attemptedIds.join(", ")}.`,
  );
};
