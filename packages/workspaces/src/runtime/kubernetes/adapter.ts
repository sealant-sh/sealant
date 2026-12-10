/**
 * The Kubernetes runtime adapter (design §D2, §D5). One implementation serves both the `k8s` and
 * `k3s` runtime families; the subclasses in `../k8s-runtime-adapter.ts` / `../k3s-runtime-adapter.ts`
 * only pick the id and a distribution profile.
 *
 * Launch, for one workspace attempt (run id):
 *   1. `supports`: family, ephemeral persistence, outbound network, the Docker service only when
 *      the operator enabled it (`SEALANT_K8S_DOCKER_ENABLED`), gVisor only with a configured
 *      RuntimeClass.
 *   2. Lower mounts (PVC + subPath) and build every manifest from the launch input.
 *   3. Create-or-adopt: Certificate, env Secret, launch Secret, Service, Pod. A 409 on create means
 *      a redelivered launch; the existing object is read and must carry this run's labels.
 *   4. Wait for the Pod to be Running (Failed / a dead container is a readable error).
 *   5. Open the REAL control channel (mTLS WebSocket, the same transport every consumer uses)
 *      and require `runtime.health` to answer — that, not Pod phase, is `ready`.
 *   6. Write credential files over that authenticated channel (stdin, never argv), then delete
 *      the launch Secret: the daemon has consumed `env.json` at boot.
 *
 * Stop deletes Pod, Service, Certificate and both Secrets; each delete tolerates not-found, and
 * the outcome is `not-found` only when the Pod itself was already gone. A Pod that is still there
 * is waited for until the apiserver no longer lists it — bounded by its grace period plus a
 * margin, never a fixed wait — so "stopped" means gone, as it does on Docker.
 *
 * Observation (`inspect` / `watchExits`): one LIST of the managed selector answers a whole
 * sweep, and one watch on the same selector reports a Pod that ends or is deleted as the
 * apiserver announces it; the worker's exit reconciler turns either into a `failed` instance.
 */
import { readFile } from "node:fs/promises";

import type { V1Pod } from "@kubernetes/client-node";
import { StreamKind } from "@sealant/runtime-client";
import { Cause, Effect, Exit, Result, Schedule, Scope } from "effect";

import {
  SealantRuntime,
  type SealantTarget,
  type SealantSession,
  type SealantError,
  type SealantWebSocketClientTls,
} from "../../sealantd/runtime/service.js";
import { CAPTURE_SOURCE_ONLY_ENV } from "../capture-source.js";
import {
  buildCredentialFilesWriteCommand,
  credentialFilesWriteFailure,
} from "../credential-files.js";
import { runHomeScriptInSession } from "../home-credentials.js";
import { buildDotfilesArchiveManifest, hasDotfilesArchives } from "../launch-material.js";
import {
  abandonLaunch,
  completeReadyLaunch,
  failLaunch,
  launchHoldsCaptures,
  reportStartedLaunch,
  type RuntimeAdapterLaunchHooks,
  type RuntimeLaunchIdentity,
} from "../launch-retention.js";
import { DOTFILES_ARCHIVE_MOUNT_PATH, collectMountIntents } from "../mount-intent.js";
import {
  parseRuntimeAdapterLaunchInput,
  parseRuntimeAdapterStopInput,
  parseRuntimeAdapterSupportInput,
  type CredentialFileInjection,
  type RuntimeAdapter,
  type RuntimeAdapterExitEvent,
  scopedExitWatch,
  type RuntimeAdapterExitWatch,
  type RuntimeAdapterExitWatchInput,
  type RuntimeAdapterInspectInput,
  type RuntimeAdapterInspectResult,
  type RuntimeAdapterLaunchInput,
  type RuntimeAdapterLaunchResult,
  type RuntimeAdapterRecoverInput,
  type RuntimeAdapterRecoverResult,
  type RuntimeAdapterStopInput,
  type RuntimeAdapterStopResult,
  type RuntimeAdapterSupport,
  type RuntimeAdapterSupportInput,
} from "../runtime-adapter.js";
import {
  adapterFail,
  adapterSync,
  adapterTry,
  type RuntimeAdapterError,
  runtimeAdapterError,
} from "../runtime-call.js";
import type { KubernetesApi, PodWatch, PodWatchEventType } from "./api.js";
import { LABEL_RUN_ID, type KubernetesRuntimeConfig } from "./config.js";
import {
  EnvSourceResolutionError,
  resolveEnvSources,
  type ResolvedEnvSources,
} from "./env-sources.js";
import {
  buildCertificate,
  buildEnvSecret,
  buildLaunchSecret,
  buildPod,
  buildService,
  DOTFILES_SUBDIR,
  LAUNCH_MOUNT_PATH,
  managedSelector,
  plainEnvEntries,
  secretEnvEntries,
  secretPayloadBytes,
  WORKSPACE_CONTAINER_NAME,
  workspaceLabels,
} from "./manifests.js";
import {
  workspaceControlEndpoint,
  workspaceResourceNames,
  workspaceServiceDnsName,
} from "./names.js";
import { lowerMountIntents, MountLoweringError } from "./volumes.js";

export type KubernetesAdapterId = "k8s" | "k3s";

export interface KubernetesRuntimeAdapterOptions {
  readonly id: KubernetesAdapterId;
  readonly config: KubernetesRuntimeConfig;
  readonly api: KubernetesApi;
  /** The worker's client mTLS material for reaching sealantd; required for readiness. */
  readonly clientTls: SealantWebSocketClientTls;
  /** Test seam: readiness polling cadence. */
  readonly pollIntervalMs?: number;
  /**
   * How long a `stop` waits past the Pod's grace period for the apiserver to drop it before
   * failing readably (a node that stopped answering keeps a Pod Terminating forever). The wait
   * itself ends the moment the Pod is gone.
   */
  readonly stopTerminationMarginMs?: number;
  /** Test seam: how long one managed-Pod LIST answers concurrent `inspect` calls. */
  readonly listCoalesceMs?: number;
  /**
   * The control-channel probe (health + credential files): `liveControlChannel` on the worker's
   * runtime, a fake in tests.
   */
  readonly controlChannel: ControlChannel;
  readonly now?: () => number;
}

/** What the adapter needs from the control channel, behind an interface for tests. */
export interface ControlChannel {
  /** Open a connection owned by the caller's scope; older fixtures may use the target methods. */
  readonly connect?: (
    target: SealantTarget,
  ) => Effect.Effect<ControlConnection, RuntimeAdapterError, Scope.Scope>;
  readonly health: (target: SealantTarget) => Effect.Effect<void, RuntimeAdapterError>;
  readonly writeCredentialFiles: (
    target: SealantTarget,
    files: readonly CredentialFileInjection[],
  ) => Effect.Effect<void, RuntimeAdapterError>;
}

/** A single control connection, held across readiness and the launch's credential writes. */
export interface ControlConnection {
  readonly health: Effect.Effect<void, RuntimeAdapterError>;
  readonly writeCredentialFiles: (
    files: readonly CredentialFileInjection[],
  ) => Effect.Effect<void, RuntimeAdapterError>;
}

/** Retain a successful probe in the launch scope; release a failed probe before retrying. */
export const connectHealthyControlChannel = (
  control: ControlChannel,
  target: SealantTarget,
): Effect.Effect<ControlConnection, RuntimeAdapterError, Scope.Scope> =>
  Effect.gen(function* () {
    const attempt = yield* Scope.fork(yield* Effect.scope);
    return yield* Effect.gen(function* () {
      const connection =
        control.connect === undefined
          ? {
              health: control.health(target),
              writeCredentialFiles: (files: readonly CredentialFileInjection[]) =>
                control.writeCredentialFiles(target, files),
            }
          : yield* control.connect(target);
      yield* connection.health;
      return connection;
    }).pipe(
      Scope.provide(attempt),
      Effect.onError((cause) => Scope.close(attempt, Exit.failCause(cause))),
    );
  });

const createAdapterError = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });

const POLL_INTERVAL_MS = 1000;
const HEALTH_RETRY = { schedule: Schedule.spaced("1 second"), times: 30 };
/** Kubernetes' own default when a Pod spec sets none. */
const DEFAULT_TERMINATION_GRACE_SECONDS = 30;
/**
 * A fenced stop's grace: SIGTERM, then SIGKILL one second later. Not zero — a zero-grace delete
 * drops the API object before the kubelet has killed anything, and the stop's wait for the Pod
 * to disappear is how termination is confirmed.
 */
const FENCE_GRACE_SECONDS = 1;
const STOP_TERMINATION_MARGIN_MS = 15_000;
/** Past the grace period, this much lateness is normal kubelet slack; beyond it the Pod is stuck. */
const TERMINATION_SLACK_MS = 5_000;
const LIST_COALESCE_MS = 250;
/** Pod watch reconnect backoff: a closed stream is reopened at once, an unreachable apiserver slowly. */
const WATCH_RECONNECT_MIN_MS = 1_000;
const WATCH_RECONNECT_MAX_MS = 30_000;

/** A run's daemon answers its health check over its control connection. */
export const controlHealth = (target: SealantTarget) =>
  Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* SealantRuntime;
      const session = yield* runtime.connect(target, { muteEvents: true });
      yield* session.health;
    }),
  );

/**
 * Writes credential files into a run's workspace over one control connection, in one attached
 * exec: the script as its only argument, every file's content on its stdin (never recorded), and
 * its outcome from its own channel, never from the connection's events, which this connection
 * does not read (sealantd sends it none). A refusal names its file.
 */
export const writeControlCredentialFiles = (
  target: SealantTarget,
  files: readonly CredentialFileInjection[],
) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (files.length === 0) return;
      const runtime = yield* SealantRuntime;
      const session = yield* runtime.connect(target, { muteEvents: true });
      yield* writeSessionCredentialFiles(session, files);
    }),
  );

const writeSessionCredentialFiles = (
  session: SealantSession,
  files: readonly CredentialFileInjection[],
): Effect.Effect<void, SealantError | Error> =>
  Effect.gen(function* () {
    if (files.length === 0) return;
    const { script, stdin } = yield* adapterSync(() => buildCredentialFilesWriteCommand(files));
    const run = yield* runHomeScriptInSession(session, script, stdin);
    const failure = credentialFilesWriteFailure(files, run);
    if (failure !== undefined)
      return yield* Effect.fail(createAdapterError("credential-file-injection-failed", failure));
  });

/**
 * The live control channel the adapters are built with, over the worker's own control runtime
 * (`SealantRuntime`), which their owner yields once.
 */
export const liveControlChannel = (
  runtime: SealantRuntime["Service"],
): ControlChannel & Required<Pick<ControlChannel, "connect">> => ({
  connect: (target) =>
    runtime.connect(target, { muteEvents: true }).pipe(
      Effect.map(
        (session): ControlConnection => ({
          health: session.health.pipe(Effect.asVoid, Effect.mapError(runtimeAdapterError)),
          writeCredentialFiles: (files) =>
            writeSessionCredentialFiles(session, files).pipe(Effect.mapError(runtimeAdapterError)),
        }),
      ),
      Effect.mapError(runtimeAdapterError),
    ),
  health: (target) =>
    controlHealth(target).pipe(
      Effect.provideService(SealantRuntime, runtime),
      Effect.mapError(runtimeAdapterError),
    ),
  writeCredentialFiles: (target, files) =>
    writeControlCredentialFiles(target, files).pipe(
      Effect.provideService(SealantRuntime, runtime),
      Effect.mapError(runtimeAdapterError),
    ),
});

// Keep the StreamKind import meaningful for readers comparing with `execInWorkspace`.
void StreamKind;

/** The support decision, pure. */
export const supportForKubernetes = (
  id: KubernetesAdapterId,
  config: Pick<
    KubernetesRuntimeConfig,
    "gvisorRuntimeClass" | "allowedWorkspaceServiceAccounts" | "docker"
  >,
  input: RuntimeAdapterSupportInput,
): RuntimeAdapterSupport => {
  const family = input.blueprint.target.runtime.family;
  if (family !== "auto" && family !== id) {
    return {
      supported: false,
      reason: "unsupported-runtime",
      message: `The ${id} adapter cannot serve runtime family '${family}'.`,
    };
  }
  if (input.blueprint.runtime.persistence !== "ephemeral") {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: "The Kubernetes adapter only supports ephemeral persistence.",
    };
  }
  const source = input.blueprint.sources.workspace;
  if (
    source.kind === "capture" &&
    source.ownerMap !== undefined &&
    input.blueprint.runtime.ociRuntime === "runsc"
  ) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "A per-person executor (source.ownerMap) runs under runc on Kubernetes, not gVisor: launch it with ociRuntime 'runc', or without an owner map.",
    };
  }
  if (!input.blueprint.runtime.network.outbound) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: "The Kubernetes adapter requires outbound network access.",
    };
  }
  if (input.blueprint.tooling.services?.docker?.enabled === true && !config.docker.enabled) {
    // Enabling it is an operator decision: every Docker-enabled workspace becomes a
    // user-namespaced Pod with a privileged (inside that namespace) rootless-dind sidecar.
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "Workspace-scoped Docker (tooling.services.docker) is not enabled on this Kubernetes deployment; the operator turns it on with SEALANT_K8S_DOCKER_ENABLED=true (chart value workspaces.docker.enabled).",
    };
  }
  const requestedServiceAccount = input.blueprint.runtime.kubernetes.serviceAccountName;
  if (
    requestedServiceAccount !== undefined &&
    !config.allowedWorkspaceServiceAccounts.includes(requestedServiceAccount)
  ) {
    // An explicit ServiceAccount is a trust grant the operator must make deliberately.
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: `ServiceAccount '${requestedServiceAccount}' is not in this deployment's workspace ServiceAccount allowlist (SEALANT_K8S_ALLOWED_WORKSPACE_SERVICE_ACCOUNTS).`,
    };
  }
  if (input.blueprint.runtime.ociRuntime === "runsc" && config.gvisorRuntimeClass === undefined) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "ociRuntime 'runsc' needs a gVisor RuntimeClass (SEALANT_K8S_GVISOR_RUNTIME_CLASS) on this cluster.",
    };
  }
  if (
    input.blueprint.sources.workspace.kind === "mount" ||
    input.blueprint.sources.mounts.length > 0
  ) {
    // Lowering is validated at launch; here we only confirm the adapter can take mounts at all.
    return { supported: true };
  }
  return { supported: true };
};

const podPhase = (pod: V1Pod | undefined): string | undefined => pod?.status?.phase;

interface PodProblem {
  readonly message: string;
  /** The container the problem points at, when one does — its log tail is worth quoting. */
  readonly container?: string | undefined;
}

const describePodProblem = (pod: V1Pod): PodProblem => {
  // Sidecars (the Docker daemon) are init containers; a Pod with one stays Pending until its
  // startup probe passes, so their state is the first place a stuck launch shows.
  const statuses = [
    ...(pod.status?.initContainerStatuses ?? []),
    ...(pod.status?.containerStatuses ?? []),
  ];
  for (const status of statuses) {
    const waiting = status.state?.waiting;
    if (waiting?.reason !== undefined && waiting.reason !== "PodInitializing") {
      return {
        message: `container '${status.name}' ${waiting.reason}${waiting.message === undefined ? "" : `: ${waiting.message}`}`,
        container: status.name,
      };
    }
    // A restarting container is `waiting`; what it printed before dying is in `lastState`.
    const terminated = status.state?.terminated ?? status.lastState?.terminated;
    if (terminated !== undefined) {
      return {
        message: `container '${status.name}' exited with ${String(terminated.exitCode)}${terminated.reason === undefined ? "" : ` (${terminated.reason})`}`,
        container: status.name,
      };
    }
  }
  const condition = pod.status?.conditions?.find(
    (c) => c.status !== "True" && c.message !== undefined,
  );
  if (condition?.message !== undefined) {
    return { message: `${condition.type}: ${condition.message}` };
  }
  return {
    message: pod.status?.message ?? pod.status?.reason ?? `phase ${podPhase(pod) ?? "unknown"}`,
  };
};

const PROBLEM_LOG_TAIL_LINES = 20;

interface PodEnd {
  readonly exitCode: number | undefined;
  /** One line: what ended, and why when the Pod says. */
  readonly reason: string;
  /** Stuck Terminating past its grace: there is no container to quote a log tail from. */
  readonly stuck: boolean;
}

const instantOf = (value: Date | string | undefined): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
};

/**
 * Whether a listed Pod has ended, and how. A terminated workspace container ends the workspace
 * even while a sidecar keeps the Pod `Running`. A Pod being deleted has not ended until its grace
 * period plus kubelet slack has passed — the stop that asked for it settles the row first — and
 * one still listed after that is stuck on a node that stopped answering.
 */
const podEnd = (pod: V1Pod, nowMs: number): PodEnd | undefined => {
  const terminated = pod.status?.containerStatuses?.find(
    (status) => status.name === WORKSPACE_CONTAINER_NAME,
  )?.state?.terminated;
  const phase = podPhase(pod);
  if (terminated !== undefined || phase === "Failed" || phase === "Succeeded") {
    return {
      exitCode: terminated?.exitCode,
      reason: describePodProblem(pod).message,
      stuck: false,
    };
  }
  const deletionAt = instantOf(pod.metadata?.deletionTimestamp);
  if (deletionAt === undefined) {
    return undefined;
  }
  const graceSeconds =
    pod.metadata?.deletionGracePeriodSeconds ??
    pod.spec?.terminationGracePeriodSeconds ??
    DEFAULT_TERMINATION_GRACE_SECONDS;
  const stuckAfter = deletionAt + graceSeconds * 1000 + TERMINATION_SLACK_MS;
  if (nowMs <= stuckAfter) {
    return undefined;
  }
  return {
    exitCode: undefined,
    reason: `Pod has been Terminating since ${new Date(deletionAt).toISOString()}; its ${String(graceSeconds)} s grace period passed without the node confirming, so the workspace is treated as ended.`,
    stuck: true,
  };
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A launch found an ENDED Pod of the same run and was told to keep ended ones (a capture
 * workspace: the Pod's emptyDir holds its staging until the Pod object is deleted). Nothing was
 * deleted.
 */
class KubernetesEndedPodFound extends Error {
  public override readonly name = "KubernetesEndedPodFound";

  public constructor(podName: string, phase: string) {
    super(
      `Pod ${podName} of this run ended (${phase}) and its emptyDir may hold the only copy of staged captures; it is kept, not replaced.`,
    );
  }
}

export class KubernetesRuntimeAdapter implements RuntimeAdapter {
  readonly id: KubernetesAdapterId;
  readonly #config: KubernetesRuntimeConfig;
  readonly #api: KubernetesApi;
  readonly #clientTls: SealantWebSocketClientTls;
  readonly #pollIntervalMs: number;
  readonly #stopTerminationMarginMs: number;
  readonly #listCoalesceMs: number;
  readonly #control: ControlChannel;
  readonly #now: () => number;

  constructor(options: KubernetesRuntimeAdapterOptions) {
    this.id = options.id;
    this.#config = options.config;
    this.#api = options.api;
    this.#clientTls = options.clientTls;
    this.#pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.#stopTerminationMarginMs = options.stopTerminationMarginMs ?? STOP_TERMINATION_MARGIN_MS;
    this.#listCoalesceMs = options.listCoalesceMs ?? LIST_COALESCE_MS;
    this.#control = options.controlChannel;
    this.#now = options.now ?? Date.now;
  }

  get config(): KubernetesRuntimeConfig {
    return this.#config;
  }

  supports(input: RuntimeAdapterSupportInput): RuntimeAdapterSupport {
    return supportForKubernetes(this.id, this.#config, parseRuntimeAdapterSupportInput(input));
  }

  /**
   * Every workspace Pod this worker manages in the namespace (for reconciliation): the run id
   * label and the Pod name (which is also the `resourceId` a stop needs).
   */
  async listManagedWorkspaces(): Promise<
    ReadonlyArray<{ readonly runId: string; readonly resourceId: string }>
  > {
    const pods = await this.#api.listPods(managedSelector(this.#config));
    const out: Array<{ runId: string; resourceId: string }> = [];
    for (const pod of pods) {
      const runId = pod.metadata?.labels?.[LABEL_RUN_ID];
      const name = pod.metadata?.name;
      if (runId !== undefined && name !== undefined) {
        out.push({ runId, resourceId: name });
      }
    }
    return out;
  }

  /**
   * Everything a launch of `runId` would have recorded about its Pod (names are deterministic):
   * what lets a Pod whose runtime row was never written be recorded, drained and stopped.
   */
  launchIdentityFor(runId: string): RuntimeLaunchIdentity {
    const names = workspaceResourceNames(runId);
    return {
      adapter: this.id,
      resourceId: names.pod,
      reference: names.pod,
      endpoint: workspaceControlEndpoint(
        names.service,
        this.#config.namespace,
        this.#config.controlPort,
      ),
    };
  }

  /** Run ids only; see `listManagedWorkspaces`. */
  async listManagedRunIds(): Promise<readonly string[]> {
    return [...new Set((await this.listManagedWorkspaces()).map((entry) => entry.runId))];
  }

  /**
   * What the cluster knows about one launched Pod. One LIST of the managed selector answers every
   * `inspect` that arrives within `listCoalesceMs`, so the worker's sweep of N instances costs one
   * request, not N GETs.
   *
   * - A Pod that reached `Failed`/`Succeeded`, or whose workspace container terminated
   *   (restartPolicy is Never, so it never comes back), is `exited` with that container's exit
   *   code and the same readable problem + log tail launch failures quote.
   * - A Pod the apiserver no longer lists is `missing` (a forced delete removes it at once).
   * - A Pod being deleted is `running` until its grace period (plus kubelet slack) has passed —
   *   the stop that asked for it settles the row first; one still listed after that is stuck on a
   *   node that stopped answering, and is `exited` with that as its detail.
   * - Anything else (`Pending`, `Running`) is `running`, the phase as `platformState`.
   */
  /**
   * Recovery of a retained capture Pod. A Pod that ended cannot be restarted (`restartPolicy:
   * Never`; a Pod's containers are never re-run once it is Failed or Succeeded), and its emptyDir
   * lives only as long as the Pod object: no new Pod can mount it. So an ended capture Pod is
   * `unsupported` here — it is KEPT (never deleted without evidence), and its staging can only be
   * copied off the node by hand (`/var/lib/kubelet/pods/<pod uid>/volumes/kubernetes.io~empty-dir/`).
   * Recovering it automatically needs a volume that outlives the Pod (a PVC per capture
   * workspace), which this adapter does not provision today. A running Pod needs no recovery.
   */
  readonly recover = (
    input: RuntimeAdapterRecoverInput,
  ): Effect.Effect<RuntimeAdapterRecoverResult, RuntimeAdapterError> =>
    this.inspect({ resourceId: input.resourceId }).pipe(
      Effect.map((state): RuntimeAdapterRecoverResult => {
        if (state.state === "running") {
          return { outcome: "running" };
        }
        if (state.state === "missing") {
          return { outcome: "missing" };
        }
        return {
          outcome: "unsupported",
          detail: `Pod ${input.resourceId} ended and a Pod cannot be restarted; its emptyDir (the staged captures) stays on its node only while the Pod object is kept. It is kept. Copy the staging off the node by hand, or discard it explicitly; automatic recovery needs a capture volume that outlives the Pod (a PVC), which is not provisioned.`,
        };
      }),
    );

  readonly inspect = (
    input: RuntimeAdapterInspectInput,
  ): Effect.Effect<RuntimeAdapterInspectResult, RuntimeAdapterError> =>
    adapterTry(async (): Promise<RuntimeAdapterInspectResult> => {
      const pods = await this.#listManagedPodsCoalesced();
      const pod = pods.find((candidate) => candidate.metadata?.name === input.resourceId);
      if (pod === undefined) {
        return { state: "missing" };
      }
      const end = podEnd(pod, this.#now());
      if (end === undefined) {
        const phase = podPhase(pod);
        return phase === undefined
          ? { state: "running" }
          : { state: "running", platformState: phase };
      }
      const detail = end.stuck ? end.reason : await this.#problemWithLog(pod);
      return {
        state: "exited",
        ...(end.exitCode === undefined ? {} : { exitCode: end.exitCode }),
        detail,
      };
    });

  #pendingList: { readonly at: number; readonly pods: Promise<readonly V1Pod[]> } | undefined;

  #listManagedPodsCoalesced(): Promise<readonly V1Pod[]> {
    const now = this.#now();
    const pending = this.#pendingList;
    if (pending !== undefined && now - pending.at <= this.#listCoalesceMs) {
      return pending.pods;
    }
    const pods = this.#api.listPods(managedSelector(this.#config));
    this.#pendingList = { at: now, pods };
    pods.catch(() => {
      // A failed LIST must not be handed to the next caller.
      if (this.#pendingList?.pods === pods) {
        this.#pendingList = undefined;
      }
    });
    return pods;
  }

  /**
   * Pod exits as the apiserver announces them: one watch on the managed selector, reopened with
   * backoff whenever it ends (the apiserver closes a watch on its own every `timeoutSeconds`; a
   * clean end is reopened at once, a failure after the backoff). Each reopen replays the current
   * Pods as `ADDED`, which is also how an exit announced while the watch was down is caught up.
   * A Pod is reported once: `exited` on a terminal phase or a dead workspace container, `missing`
   * on `DELETED` — unless its exit was already reported. A Pod being deleted within its grace
   * period is not an exit here either; the poll (`inspect`) is what notices one that gets stuck.
   */
  watchExits(input: RuntimeAdapterExitWatchInput): Effect.Effect<void, never, Scope.Scope> {
    return scopedExitWatch(() => this.#openExitWatch(input));
  }

  #openExitWatch(input: RuntimeAdapterExitWatchInput): RuntimeAdapterExitWatch {
    const wanted = input.resourceIds === undefined ? undefined : new Set(input.resourceIds);
    const reported = new Set<string>();
    let closed = false;
    let watch: PodWatch | undefined;
    let reconnectTimer: NodeJS.Timeout | undefined;
    let backoffMs = WATCH_RECONNECT_MIN_MS;

    const report = (resourceId: string, result: RuntimeAdapterExitEvent["result"]): void => {
      if (reported.has(resourceId)) {
        return;
      }
      reported.add(resourceId);
      input.onExit({ resourceId, result });
    };
    const onEvent = (type: PodWatchEventType, pod: V1Pod): void => {
      // An event proves the stream is healthy; the next drop retries promptly again.
      backoffMs = WATCH_RECONNECT_MIN_MS;
      const name = pod.metadata?.name;
      if (name === undefined || (wanted !== undefined && !wanted.has(name))) {
        return;
      }
      if (type === "DELETED") {
        report(name, { state: "missing" });
        // A name can be reused by a relaunch of the same run; its next exit must report again.
        reported.delete(name);
        return;
      }
      if (type === "BOOKMARK") {
        return;
      }
      const end = podEnd(pod, this.#now());
      if (end !== undefined) {
        report(name, {
          state: "exited",
          ...(end.exitCode === undefined ? {} : { exitCode: end.exitCode }),
          detail: end.reason,
        });
      }
    };
    const open = (): void => {
      if (closed) {
        return;
      }
      watch = this.#api.watchPods(managedSelector(this.#config), {
        onEvent,
        onEnd: (error) => {
          watch = undefined;
          if (closed) {
            return;
          }
          const delay = error === undefined ? WATCH_RECONNECT_MIN_MS : backoffMs;
          if (error !== undefined) {
            input.onError?.(error);
            backoffMs = Math.min(backoffMs * 2, WATCH_RECONNECT_MAX_MS);
          }
          reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            open();
          }, delay);
          reconnectTimer.unref();
        },
      });
    };
    open();

    return {
      close: () => {
        closed = true;
        if (reconnectTimer !== undefined) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
        watch?.close();
        watch = undefined;
      },
    };
  }

  readonly launch = (
    input: RuntimeAdapterLaunchInput,
    hooks?: RuntimeAdapterLaunchHooks,
  ): Effect.Effect<RuntimeAdapterLaunchResult, RuntimeAdapterError> => {
    return Effect.gen({ self: this }, function* () {
      const parsed = yield* adapterSync(() => parseRuntimeAdapterLaunchInput(input));
      const planned = yield* adapterTry(() => this.#plan(parsed));
      const { names, pod, launchSecret, endpoint, runId } = planned;
      const identity: RuntimeLaunchIdentity = {
        adapter: this.id,
        resourceId: names.pod,
        reference: names.pod,
        endpoint,
      };
      const target: SealantTarget = {
        kind: "websocket",
        url: endpoint,
        tls: {
          ...this.#clientTls,
          servername: workspaceServiceDnsName(names.service, this.#config.namespace),
        },
      };
      const removeAll = adapterTry(() => this.#deleteAll(names));

      // From here the Pod may exist. A launch ended by a defect or an interruption (a shutdown, the
      // job given up) gets the same preservation policy as a failed one, so it leaves no Pod behind
      // that the policy would delete; the typed failures below have already been decided.
      return yield* Effect.gen({ self: this }, function* () {
        // A capture Pod that ended (a Failed Pod's emptyDir holds its staging) is never replaced.
        yield* adapterTry(() =>
          this.#ensurePod(pod, runId, { keepEnded: launchHoldsCaptures(parsed.blueprint) }),
        ).pipe(
          Effect.catch((error) =>
            failLaunch({
              blueprint: parsed.blueprint,
              identity: error.cause instanceof KubernetesEndedPodFound ? identity : undefined,
              runtime: "exited",
              error,
            }),
          ),
        );

        // The Pod exists: from here a capture Pod runs writers whether or not this worker's probe
        // gets through (a control-network partition, a TLS fault). A capture-sourced launch that
        // fails from now on keeps the Pod (`launch-retention.ts`); anything else is deleted.
        const connection = yield* Effect.gen({ self: this }, function* () {
          yield* reportStartedLaunch(hooks, identity);
          yield* this.#awaitRunning(names.pod, runId);
          return yield* this.#awaitHealthy(target, names.pod);
        }).pipe(
          Effect.catch((error) =>
            failLaunch({
              blueprint: parsed.blueprint,
              identity,
              runtime: "running",
              error,
              cleanup: removeAll,
            }),
          ),
        );

        return yield* completeReadyLaunch({
          blueprint: parsed.blueprint,
          identity,
          hooks,
          steps: Effect.gen({ self: this }, function* () {
            if (parsed.credentialFiles !== undefined && parsed.credentialFiles.length > 0) {
              yield* connection.writeCredentialFiles(parsed.credentialFiles);
            }
            // The daemon consumed env.json and the dotfiles at boot; nothing may still need the
            // Secret.
            if (launchSecret !== undefined) {
              yield* adapterTry(() => this.#api.deleteSecret(names.launchSecret));
            }
            return {
              adapter: this.id,
              resourceId: names.pod,
              reference: names.pod,
              status: "ready" as const,
              endpoint,
            };
          }),
          cleanup: removeAll,
        });
      }).pipe(
        Effect.scoped,
        Effect.onError((cause) =>
          Cause.hasFails(cause)
            ? Effect.void
            : abandonLaunch({
                blueprint: parsed.blueprint,
                identity,
                runtime: "running",
                cleanup: removeAll,
              }),
        ),
      );
    });
  };

  /**
   * Everything a launch creates before its Pod, from the launch input: its manifests, its env
   * sources resolved now, and its Certificate, Secrets and Service created or adopted.
   */
  async #plan(parsed: RuntimeAdapterLaunchInput) {
    const support = this.supports({ blueprint: parsed.blueprint });
    if (!support.supported) {
      throw createAdapterError(support.reason, support.message);
    }
    const runId = parsed.runId;
    if (runId === undefined) {
      throw createAdapterError(
        "unsupported-runtime-requirement",
        "The Kubernetes adapter needs a run id to derive deterministic resource names.",
      );
    }
    const config = this.#config;
    const names = workspaceResourceNames(runId);
    const labels = workspaceLabels(config, {
      runId,
      adapter: this.id,
      workspaceId: parsed.workspaceId,
      principalId: parsed.principalId,
      pool: parsed.pool,
    });

    // Cluster env sources: the worker resolves each bound object NOW, so this launch's snapshot
    // survives container crash-restarts and rotation reaches only later launches. Failures are
    // readable and name the binding (env-sources.ts owns the bindability rules).
    let boundSources: ResolvedEnvSources = { configMapEnv: [], secretEnv: {} };
    if (parsed.blueprint.runtime.envFrom.length > 0) {
      try {
        boundSources = await resolveEnvSources(
          this.#api,
          { managedBy: config.managedBy },
          parsed.blueprint.runtime.envFrom,
        );
      } catch (error) {
        if (error instanceof EnvSourceResolutionError) {
          throw createAdapterError(error.code, error.message);
        }
        throw error;
      }
    }
    // Bound keys are the weakest layer on BOTH lanes: any explicitly delivered name — caller env,
    // platform controls, credential env, or the secret channel — wins on collision, so a crafted
    // bound Secret can never displace e.g. a channel token.
    const explicitNames = new Set([
      ...Object.keys(parsed.blueprint.runtime.userEnv ?? {}),
      ...Object.keys(parsed.blueprint.runtime.env),
      ...Object.keys(parsed.platformEnv ?? {}),
      ...Object.keys(parsed.credentialEnv ?? {}),
      ...Object.keys(parsed.secretEnv ?? {}),
    ]);
    const boundSecretEnv = Object.fromEntries(
      Object.entries(boundSources.secretEnv).filter(([key]) => !explicitNames.has(key)),
    );
    const secretEnv =
      Object.keys(boundSecretEnv).length === 0
        ? parsed.secretEnv
        : { ...boundSecretEnv, ...parsed.secretEnv };

    // Mounts: every intent except launch material lowers from the store claims; a staged
    // dotfiles dir (too large for the Secret) is itself a launch-material intent on the staging
    // claim, which the same mapping table covers.
    const intents = collectMountIntents({
      blueprint: parsed.blueprint,
      dotfilesArchiveDir: parsed.dotfilesArchiveDir,
      // secret env never travels via a directory on Kubernetes
      secretEnvDir: undefined,
    });
    let lowered;
    try {
      lowered = lowerMountIntents(intents, config.volumeMappings);
    } catch (error) {
      if (error instanceof MountLoweringError) {
        throw createAdapterError(error.code, error.message);
      }
      throw error;
    }

    // Launch Secret: boot secret env + dotfiles that fit. Dotfiles that did not fit were staged
    // on the staging claim by the stager and arrive as `dotfilesArchiveDir`.
    const dotfilesInSecret =
      parsed.dotfilesArchiveDir === undefined && hasDotfilesArchives(parsed.blueprint)
        ? {
            manifestJson: `${JSON.stringify(buildDotfilesArchiveManifest(parsed.blueprint.runtime.dotfilesArchives))}\n`,
            archives: parsed.blueprint.runtime.dotfilesArchives.map((archive) =>
              Buffer.from(archive.data, "base64"),
            ),
          }
        : undefined;
    const launchSecret = buildLaunchSecret(names, config.namespace, labels, {
      secretEnvJson: secretEnv === undefined ? undefined : JSON.stringify(secretEnv),
      dotfiles: dotfilesInSecret,
    });
    if (
      launchSecret !== undefined &&
      secretPayloadBytes(launchSecret) > config.launchSecretBudgetBytes
    ) {
      throw createAdapterError(
        "launch-material-too-large",
        `Launch material is ${Math.round(secretPayloadBytes(launchSecret) / 1024)} KiB, over the ${Math.round(config.launchSecretBudgetBytes / 1024)} KiB Secret budget; configure a staging claim (SEALANT_K8S_STAGING_LOGICAL_ROOT) for large dotfiles archives.`,
      );
    }
    // What the daemon reads: staged archives are mounted at the fixed launch-material path, small
    // ones are projected into the launch Secret.
    const dotfilesArchiveDir =
      parsed.dotfilesArchiveDir !== undefined
        ? DOTFILES_ARCHIVE_MOUNT_PATH
        : dotfilesInSecret === undefined
          ? undefined
          : `${LAUNCH_MOUNT_PATH}/${DOTFILES_SUBDIR}`;

    const cloneAuthKeyBase64 =
      parsed.workspaceCloneAuth?.type === "file-ref"
        ? await this.#readCloneKeyBase64(parsed.workspaceCloneAuth.path)
        : undefined;
    const secretEntries = secretEnvEntries(parsed, cloneAuthKeyBase64);
    const envSecret = buildEnvSecret(names, config.namespace, labels, secretEntries);
    // Bound ConfigMap keys go FIRST: the Pod env list is last-wins, so every later entry —
    // caller env included — shadows them (invariant: explicit wins over bound).
    const plainEnv = [
      // The capture source's own names never come from a bound object.
      ...boundSources.configMapEnv.filter(([key]) => !CAPTURE_SOURCE_ONLY_ENV.has(key)),
      ...plainEnvEntries(parsed, config, {
        secretEnvFile: secretEnv !== undefined,
        dotfilesArchiveDir,
      }),
    ];

    const priorityClassName =
      parsed.pool === "hot" ? config.hotPoolPriorityClass : config.workspacePriorityClass;
    const pod = buildPod({
      names,
      config,
      labels,
      input: parsed,
      lowered,
      plainEnv,
      secretEnvKeys: secretEntries.map(([key]) => key),
      launchSecret,
      priorityClassName,
    });
    const certificate = buildCertificate(names, config, labels);
    const service = buildService(names, config, labels, runId);

    // Create or adopt, in dependency order. Secrets are replaced on conflict (a redelivery may
    // carry re-resolved tokens); everything else must already be ours.
    await this.#ensureCertificate(certificate, runId);
    if (envSecret !== undefined) {
      await this.#ensureSecret(envSecret, runId);
    }
    if (launchSecret !== undefined) {
      await this.#ensureSecret(launchSecret, runId);
    }
    await this.#ensureService(service, runId);
    const endpoint = workspaceControlEndpoint(names.service, config.namespace, config.controlPort);
    return { names, pod, launchSecret, endpoint, runId };
  }

  readonly stop = (
    input: RuntimeAdapterStopInput,
  ): Effect.Effect<RuntimeAdapterStopResult, RuntimeAdapterError> => {
    const api = this.#api;
    return Effect.gen({ self: this }, function* () {
      const parsed = yield* adapterSync(() => parseRuntimeAdapterStopInput(input));
      // `resourceId` IS the pod name (derived from the run id); sibling names derive from it.
      const podName = parsed.resourceId;
      const base = podName;
      const existing = yield* adapterTry(() => api.getPod(podName));
      if (existing !== undefined) {
        // A fence shortens the grace so the kubelet kills the containers at once; a planned stop
        // leaves the Pod its own window (sealantd flushes on SIGTERM). Either way the wait below
        // ends when the apiserver drops the Pod — that, not a timer, is termination confirmed.
        const graceSeconds =
          parsed.fence === true
            ? FENCE_GRACE_SECONDS
            : (existing.metadata?.deletionGracePeriodSeconds ??
              existing.spec?.terminationGracePeriodSeconds ??
              DEFAULT_TERMINATION_GRACE_SECONDS);
        yield* adapterTry(() =>
          api.deletePod(
            podName,
            parsed.fence === true ? { gracePeriodSeconds: FENCE_GRACE_SECONDS } : undefined,
          ),
        );
        yield* this.#awaitGone(podName, graceSeconds * 1000 + this.#stopTerminationMarginMs);
      }
      // The siblings: idempotent cleanup whether or not the Pod was still there.
      yield* adapterTry(async () => {
        await api.deleteService(base);
        await api.deleteCertificate(base);
        await api.deleteSecret(`${base}-launch`);
        await api.deleteSecret(`${base}-env`);
        await api.deleteSecret(`${base}-tls`);
      });
      // Match the Docker adapter's contract — the stop that INITIATES teardown reports "stopped",
      // any later one "not-found" — by treating a Pod that was already Terminating as gone.
      const alreadyStopping =
        existing === undefined || existing.metadata?.deletionTimestamp !== undefined;
      return {
        adapter: this.id,
        resourceId: parsed.resourceId,
        outcome: alreadyStopping ? ("not-found" as const) : ("stopped" as const),
      };
    });
  };

  async #deleteAll(names: ReturnType<typeof workspaceResourceNames>): Promise<void> {
    await this.#api.deletePod(names.pod);
    await this.#api.deleteService(names.service);
    await this.#api.deleteCertificate(names.certificate);
    await this.#api.deleteSecret(names.launchSecret);
    await this.#api.deleteSecret(names.envSecret);
    await this.#api.deleteSecret(names.tlsSecret);
  }

  async #readCloneKeyBase64(path: string | undefined): Promise<string | undefined> {
    if (path === undefined || path.length === 0) {
      return undefined;
    }
    let keyData: string;
    try {
      keyData = await readFile(path, "utf8");
    } catch (error) {
      throw createAdapterError(
        "unsupported-access-mode",
        `Workspace clone key could not be read at '${path}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const trimmed = keyData.trim();
    if (trimmed.length === 0) {
      throw createAdapterError(
        "unsupported-access-mode",
        `Workspace clone key file is empty: ${path}`,
      );
    }
    return Buffer.from(`${trimmed}\n`, "utf8").toString("base64");
  }

  #assertOurs(kind: string, labels: Record<string, string> | undefined, runId: string): void {
    if (
      labels?.[LABEL_RUN_ID] !==
      workspaceLabels(this.#config, { runId, adapter: this.id })[LABEL_RUN_ID]
    ) {
      throw createAdapterError(
        "adapter-unavailable",
        `A ${kind} with this run's name exists but is not labelled for run ${runId}; refusing to adopt it.`,
      );
    }
  }

  async #ensureCertificate(
    certificate: ReturnType<typeof buildCertificate>,
    runId: string,
  ): Promise<void> {
    const created = await this.#api.createCertificate(certificate);
    if (created.outcome === "conflict") {
      const existing = await this.#api.getCertificate(certificate.metadata.name);
      this.#assertOurs("Certificate", existing?.metadata.labels, runId);
    }
  }

  async #ensureSecret(
    secret: NonNullable<ReturnType<typeof buildEnvSecret>>,
    runId: string,
  ): Promise<void> {
    const created = await this.#api.createSecret(secret);
    if (created.outcome === "conflict") {
      const existing = await this.#api.getSecret(secret.metadata?.name ?? "");
      this.#assertOurs("Secret", existing?.metadata?.labels, runId);
      await this.#api.replaceSecret(secret);
    }
  }

  async #ensureService(service: ReturnType<typeof buildService>, runId: string): Promise<void> {
    const created = await this.#api.createService(service);
    if (created.outcome === "conflict") {
      const existing = await this.#api.getService(service.metadata?.name ?? "");
      this.#assertOurs("Service", existing?.metadata?.labels, runId);
    }
  }

  async #ensurePod(
    pod: V1Pod,
    runId: string,
    options: {
      /** Never delete an ended Pod of this run: throw `KubernetesEndedPodFound` (capture). */
      readonly keepEnded: boolean;
    },
  ): Promise<"created" | "adopted" | "recreated"> {
    const name = pod.metadata?.name ?? "";
    const created = await this.#api.createPod(pod);
    if (created.outcome === "created") {
      return "created";
    }
    const existing = await this.#api.getPod(name);
    this.#assertOurs("Pod", existing?.metadata?.labels, runId);
    const phase = podPhase(existing);
    if ((phase === "Failed" || phase === "Succeeded") && options.keepEnded) {
      throw new KubernetesEndedPodFound(name, phase);
    }
    if (phase === "Failed" || phase === "Succeeded") {
      // A dead Pod from an earlier attempt at this run: replace it (restartPolicy is Never).
      await this.#api.deletePod(name);
      await this.#awaitGonePromise(name, this.#config.readinessTimeoutMs);
      const recreated = await this.#api.createPod(pod);
      if (recreated.outcome === "conflict") {
        throw createAdapterError(
          "adapter-unavailable",
          `Pod ${name} could not be recreated after deletion.`,
        );
      }
      return "recreated";
    }
    return "adopted";
  }

  /** Poll until the apiserver no longer lists the Pod; readable failure once `timeoutMs` passes. */
  #awaitGone(name: string, timeoutMs: number): Effect.Effect<void, RuntimeAdapterError> {
    return Effect.gen({ self: this }, function* () {
      const deadline = this.#now() + timeoutMs;
      while ((yield* adapterTry(() => this.#api.getPod(name))) !== undefined) {
        if (this.#now() > deadline) {
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `Pod ${name} was still Terminating ${String(timeoutMs)} ms after its delete; the node may have stopped answering.`,
            ),
          );
        }
        yield* Effect.sleep(this.#pollIntervalMs);
      }
    });
  }

  /** `#awaitGone` for the Promise half of a launch (`#ensurePod`), which runs inside one call. */
  async #awaitGonePromise(name: string, timeoutMs: number): Promise<void> {
    const deadline = this.#now() + timeoutMs;
    while ((await this.#api.getPod(name)) !== undefined) {
      if (this.#now() > deadline) {
        throw createAdapterError(
          "adapter-unavailable",
          `Pod ${name} was still Terminating ${String(timeoutMs)} ms after its delete; the node may have stopped answering.`,
        );
      }
      await sleep(this.#pollIntervalMs);
    }
  }

  #awaitRunning(name: string, runId: string): Effect.Effect<void, RuntimeAdapterError> {
    return Effect.gen({ self: this }, function* () {
      const deadline = this.#now() + this.#config.readinessTimeoutMs;
      for (;;) {
        const last = yield* adapterTry(() => this.#api.getPod(name));
        const phase = podPhase(last);
        if (phase === "Running") {
          return;
        }
        if (last === undefined) {
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `Pod ${name} for run ${runId} disappeared while starting.`,
            ),
          );
        }
        if (phase === "Failed" || phase === "Succeeded") {
          const problem = yield* adapterTry(() => this.#problemWithLog(last));
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `Pod ${name} for run ${runId} ended before it became ready: ${problem}.`,
            ),
          );
        }
        if (this.#now() > deadline) {
          const problem = yield* adapterTry(() => this.#problemWithLog(last));
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `Pod ${name} for run ${runId} was not Running within ${String(this.#config.readinessTimeoutMs)} ms: ${problem}.`,
            ),
          );
        }
        yield* Effect.sleep(this.#pollIntervalMs);
      }
    });
  }

  /**
   * The Pod's problem, and — when it points at a container — that container's last log lines,
   * so "container 'docker' exited with 1" arrives with the reason instead of a `kubectl logs`
   * round trip on a Pod the failure path is about to delete.
   */
  async #problemWithLog(pod: V1Pod): Promise<string> {
    const problem = describePodProblem(pod);
    const podName = pod.metadata?.name;
    if (problem.container === undefined || podName === undefined) {
      return problem.message;
    }
    const tail = (
      await this.#api.readPodLogTail(podName, problem.container, PROBLEM_LOG_TAIL_LINES)
    ).trim();
    return tail === ""
      ? problem.message
      : `${problem.message}\n--- ${problem.container} log tail ---\n${tail}`;
  }

  #awaitHealthy(
    target: SealantTarget,
    podName: string,
  ): Effect.Effect<ControlConnection, RuntimeAdapterError, Scope.Scope> {
    return Effect.gen({ self: this }, function* () {
      const deadline = this.#now() + this.#config.readinessTimeoutMs;
      let lastError: RuntimeAdapterError | undefined;
      while (this.#now() <= deadline) {
        const answered = yield* Effect.result(connectHealthyControlChannel(this.#control, target));
        if (Result.isSuccess(answered)) return answered.success;
        lastError = answered.failure;
        // The Pod may have died while we were connecting; surface that instead of a TLS error.
        const pod = yield* adapterTry(() => this.#api.getPod(podName));
        const phase = podPhase(pod);
        if (pod !== undefined && (phase === "Failed" || phase === "Succeeded")) {
          const problem = yield* adapterTry(() => this.#problemWithLog(pod));
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `Pod ${podName} ended before its control channel answered: ${problem}.`,
            ),
          );
        }
        yield* Effect.sleep(this.#pollIntervalMs);
      }
      return yield* adapterFail(
        createAdapterError(
          "adapter-unavailable",
          `sealantd in ${podName} did not answer over ${target.kind === "websocket" ? target.url : "the control channel"} within ${String(this.#config.readinessTimeoutMs)} ms: ${lastError?.message ?? "no attempt was made"}`,
        ),
      );
    });
  }
}

void HEALTH_RETRY;
