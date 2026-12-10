/**
 * The AWS Lambda MicroVM runtime adapter: one Firecracker MicroVM per workspace attempt.
 *
 * Launch, for one run id:
 *   1. `supports`: family, ephemeral persistence, outbound network; no DinD, no gVisor
 *      selection, no host mounts, no cluster env references (none of those exist on this
 *      platform).
 *   2. `RunMicrovm` from the deployment's image with `clientToken` = a digest of the run id, so a
 *      redelivered launch gets the SAME MicroVM back instead of a second one. The run-hook
 *      payload carries only the launch secret (`agent-contract.ts`).
 *   3. Poll `GetMicrovm` until RUNNING (the /run hook has answered; the endpoint routes).
 *   4. Push the launch material to the in-VM agent over the VM's authenticated endpoint —
 *      boot env, the sealed secret env file, inline dotfiles — which writes the files (0600)
 *      and starts `sealantd boot`. A 409 means an earlier delivery already booted it: adopt.
 *   5. Open the REAL control channel (WebSocket through the endpoint, relayed by the agent to
 *      the daemon's socket) and require `runtime.health` to answer — that is `ready`.
 *   6. Write credential files over that authenticated channel (stdin, never argv).
 *
 * Stop is `TerminateMicrovm`; the platform runs the image's /terminate hook first, where the
 * agent flushes captures (`sealantctl capture flush`). Fencing (ADR-0015) additionally waits
 * for TERMINATED so a replacement executor can claim the worktree knowing the old VM cannot
 * write again. `inspect` / `watchExits` poll `GetMicrovm`: there is no event stream.
 *
 * Sources (read 2026-09-13):
 *   https://docs.aws.amazon.com/lambda/latest/microvm-api/API_RunMicrovm.html
 *   https://docs.aws.amazon.com/lambda/latest/dg/microvms-how-it-works.html#microvms-transitions
 *   https://docs.aws.amazon.com/lambda/latest/dg/microvms-networking.html
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";

import type { MicrovmPublication } from "@sealant/validators";
import { Cause, Effect, Exit, Result, Schema, Scope } from "effect";

import type { SealantTarget } from "../../sealantd/runtime/service.js";
import { inlineDotfilesFromDir } from "../inline-dotfiles.js";
import {
  connectHealthyControlChannel,
  type ControlChannel,
  type ControlConnection,
} from "../kubernetes/adapter.js";
import {
  abandonLaunch,
  completeReadyLaunch,
  failLaunch,
  reportStartedLaunch,
  type RuntimeAdapterLaunchHooks,
  type RuntimeLaunchIdentity,
} from "../launch-retention.js";
import { nativeBootEnv } from "../native-boot-env.js";
import {
  nothingToSaveDetail,
  SEALANTD_EXIT_NOTHING_TO_SAVE,
  parseMicrovmLaunchInput,
  parseRuntimeAdapterStopInput,
  parseRuntimeAdapterSupportInput,
  removalRefused,
  type RuntimeAdapter,
  type RuntimeAdapterExitWatchInput,
  type RuntimeAdapterInspectInput,
  type RuntimeAdapterInspectResult,
  type MicrovmLaunchInput,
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
import {
  AGENT_CONTRACT_VERSION,
  AGENT_CONTROL_ROUTE,
  AGENT_HEALTH_ROUTE,
  AGENT_LAUNCH_ROUTE,
  AGENT_RECOVER_CONTRACT_VERSION,
  AGENT_RECOVER_ROUTE,
  agentHealthResponseSchema,
  agentLaunchResponseSchema,
  agentRecoverResponseSchema,
  DAEMON_EXIT_OUTPUT_MAX_CHARS,
  DOCKER_AGENT_CONTRACT_VERSION,
  DOTFILES_ARCHIVE_DIR,
  launchSecretForRun,
  SECRET_ENV_FILE_PATH,
  type AgentHealthResponse,
  type AgentLaunchRequest,
  type AgentRecoverRequest,
  type RunHookPayload,
} from "./agent-contract.js";
import {
  isServiceRefusal,
  type MicrovmApi,
  type MicrovmDescription,
  type MicrovmRunInput,
} from "./api.js";
import type { MicrovmRuntimeConfig } from "./config.js";
import type { MicrovmEndpointTokens } from "./endpoint-tokens.js";

export interface MicrovmRuntimeAdapterOptions {
  readonly config: MicrovmRuntimeConfig;
  readonly api: MicrovmApi;
  /**
   * The process's endpoint-token store (`makeMicrovmEndpointTokens`), shared with its target
   * derivation so control connections reuse cached tokens.
   */
  readonly tokens: MicrovmEndpointTokens;
  /** Test seam; defaults to global fetch. */
  readonly fetchImpl?: typeof fetch;
  /**
   * The control-channel probe (health + credential files): `liveControlChannel` on the worker's
   * runtime, a fake in tests.
   */
  readonly controlChannel: ControlChannel;
  /** Test seam: readiness polling cadence. */
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
}

const POLL_INTERVAL_MS = 1000;
const RUN_HOOK_PAYLOAD_MAX_BYTES = 4_096;

/** The bound on the stop's read of the VM before it asks for the termination (review 9 #5). */
export const MICROVM_STOP_READ_BOUND_MS = 30_000;
/** The bound on TerminateMicrovm, retries included: nothing of it is signed after this. */
export const MICROVM_TERMINATE_BOUND_MS = 60_000;
/**
 * How long a TerminateMicrovm issued for a removal can still act (review 9 #5, decision 27):
 * every request of it is signed within the two bounds above of the removal being issued, and AWS
 * accepts a SigV4-signed request only within 15 minutes of its signing time (5 for most
 * services). Past this, a VM the platform still has was not terminated by it and never will be.
 */
/**
 * The bound on the agent's recovery request (review 9 #8): the agent kills what the dead daemon
 * left and starts sealantd in recovery mode, then answers; one that does not answer in time is a
 * failed attempt, never a recovery sweep stalled on one VM while another reaches its cap.
 */
export const MICROVM_AGENT_RECOVER_BOUND_MS = 90_000;
/** The bound on one agent health read (inspect, readiness). */
export const MICROVM_AGENT_HEALTH_BOUND_MS = 20_000;

export const MICROVM_REMOVAL_FENCE_MS =
  MICROVM_STOP_READ_BOUND_MS + MICROVM_TERMINATE_BOUND_MS + 15 * 60_000 + 3 * 60_000;

const createAdapterError = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Docker client selection belongs to the guest service; launch material cannot redirect it. */
const MICROVM_DOCKER_RESERVED_ENV_NAMES = [
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_CERTDIR",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
] as const;

type MicrovmDockerFailureReason =
  | "spawn-failed"
  | "directory-preparation-failed"
  | "readiness-timeout"
  | "exited"
  | "probe-failed"
  // Boat's engine only (its own containerd, and a container run at readiness); the health schema
  // is shared, so a MicroVM reading one still names it.
  | "containerd-failed"
  | "container-probe-failed";

interface MicrovmGuestFailureDetails {
  readonly failureReason?: MicrovmDockerFailureReason | undefined;
  readonly guestExitCode?: number | null | undefined;
  readonly guestSignal?: string | null | undefined;
}

const SAFE_GUEST_SIGNALS: ReadonlySet<string> = new Set([
  "SIGABRT",
  "SIGALRM",
  "SIGBUS",
  "SIGCHLD",
  "SIGCONT",
  "SIGFPE",
  "SIGHUP",
  "SIGILL",
  "SIGINT",
  "SIGIO",
  "SIGKILL",
  "SIGPIPE",
  "SIGPROF",
  "SIGPWR",
  "SIGQUIT",
  "SIGSEGV",
  "SIGSTOP",
  "SIGSYS",
  "SIGTERM",
  "SIGTRAP",
  "SIGTSTP",
  "SIGTTIN",
  "SIGTTOU",
  "SIGURG",
  "SIGUSR1",
  "SIGUSR2",
  "SIGVTALRM",
  "SIGWINCH",
  "SIGXCPU",
  "SIGXFSZ",
]);

const safeGuestSignal = (signal: string | null): string | null | undefined =>
  signal === null ? null : SAFE_GUEST_SIGNALS.has(signal) ? signal : undefined;

class MicrovmGuestFailure extends Error {
  override readonly name = "MicrovmGuestFailure";
  readonly code = "microvm-guest-failed" as const;
  readonly failureReason: MicrovmDockerFailureReason | undefined;
  readonly guestExitCode: number | null | undefined;
  readonly guestSignal: string | null | undefined;

  constructor(
    readonly phase: "protocol" | "sealantd" | "docker",
    message: string,
    details: MicrovmGuestFailureDetails = {},
  ) {
    super(message);
    this.failureReason = details.failureReason;
    this.guestExitCode = details.guestExitCode;
    this.guestSignal = details.guestSignal;
  }
}

/** Wait `ms`; a caller that gives the call up ends the wait at once. */
const sleep = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  setTimeout(ms, undefined, signal === undefined ? undefined : { signal });

/** A bound of `ms` on one request, which also ends when the caller gives the call up. */
const boundedBy = (ms: number, signal: AbortSignal | undefined): AbortSignal =>
  signal === undefined
    ? AbortSignal.timeout(ms)
    : AbortSignal.any([AbortSignal.timeout(ms), signal]);

/** The caller's signal as a platform call's options; none when it gave none. */
const callerBound = (signal: AbortSignal | undefined) =>
  signal === undefined ? undefined : { signal };

const wantsDockerService = (input: RuntimeAdapterSupportInput): boolean =>
  input.blueprint.tooling.services?.docker?.enabled === true;

/** The support decision, pure. */
export const supportForMicrovm = (
  config: Pick<MicrovmRuntimeConfig, "dockerService">,
  input: RuntimeAdapterSupportInput,
): RuntimeAdapterSupport => {
  const family = input.blueprint.target.runtime.family;
  if (family !== "auto" && family !== "microvm") {
    return {
      supported: false,
      reason: "unsupported-runtime",
      message: `The microvm adapter cannot serve runtime family '${family}'.`,
    };
  }
  if (input.blueprint.runtime.persistence !== "ephemeral") {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: "The microvm adapter only supports ephemeral persistence.",
    };
  }
  if (!input.blueprint.runtime.network.outbound) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "The microvm adapter cannot disable outbound network access; egress is a property of the VM's network connector.",
    };
  }
  // Workspace-scoped Docker is a property of the image built for the blueprint: the builder adds
  // the engine and creates that image, and only that image, with the elevated OS capability.
  if (wantsDockerService(input) && !config.dockerService) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "Workspace-scoped Docker (tooling.services.docker) is not enabled on this Lambda MicroVM deployment (SEALANT_MICROVM_DOCKER_ENABLED).",
    };
  }
  if (input.blueprint.runtime.ociRuntime === "runsc") {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "ociRuntime 'runsc' is not selectable on Lambda MicroVMs; the Firecracker VM is the isolation boundary.",
    };
  }
  const source = input.blueprint.sources.workspace;
  if (source.kind === "mount" || source.kind === "standby") {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "A mount or standby workspace source names a host path no MicroVM can see; use a capture source (sealantd ADR-0015) or a git source.",
    };
  }
  if (
    input.blueprint.runtime.envFrom.length > 0 ||
    input.blueprint.runtime.kubernetes.serviceAccountName !== undefined
  ) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "Cluster env references (runtime.envFrom, kubernetes.serviceAccountName) resolve only on Kubernetes runtimes.",
    };
  }
  if (input.blueprint.sources.mounts.length > 0) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: "Extra host mounts (sources.mounts) are not available in Lambda MicroVMs.",
    };
  }
  return { supported: true };
};

/**
 * `RunMicrovm.clientToken` for a run: 1–128 characters, deterministic per run so a redelivered
 * launch returns the MicroVM already running for it. Digested rather than passed through so any
 * run id shape (uuid, ulid, prefixed) satisfies the API's constraint.
 */
export const clientTokenForRun = (runId: string): string =>
  createHash("sha256").update(`sealant-microvm-run:${runId}`).digest("hex");

/**
 * When the platform ends a MicroVM: its start plus its maximum duration (suspended time
 * included). The platform's own `startedAt` wins; without one, the instant the RunMicrovm request
 * was sent stands in — for a VM that request started, never later than the true start, so the
 * deadline errs early, the safe direction for a caller planning a drain before it. (A redelivered
 * launch that adopts an older VM by client token relies on the platform reporting `startedAt`.)
 */
export const microvmDeadline = (
  running: MicrovmDescription,
  requested: MicrovmDescription,
  requestedAtMs: number,
  configuredMaxDurationSeconds: number,
): string => {
  const startedAtMs =
    running.startedAt?.getTime() ?? requested.startedAt?.getTime() ?? requestedAtMs;
  const maxDurationSeconds =
    running.maximumDurationInSeconds ??
    requested.maximumDurationInSeconds ??
    configuredMaxDurationSeconds;
  return new Date(startedAtMs + maxDurationSeconds * 1000).toISOString();
};

/** The RunMicrovm request for a run; pure, pinned by the golden test. */
export const buildRunInput = (
  config: MicrovmRuntimeConfig,
  runId: string,
  launchSecret: string,
  options: {
    readonly dockerService: "disabled" | "required";
    /** The image built from the blueprint. A MicroVM boots that image and no other. */
    readonly image: { readonly imageArn: string; readonly imageVersion: string };
  },
): MicrovmRunInput => {
  const payload: RunHookPayload =
    options.dockerService === "required"
      ? {
          version: DOCKER_AGENT_CONTRACT_VERSION,
          runId,
          launchSecret,
          services: { docker: "required" },
        }
      : { version: AGENT_CONTRACT_VERSION, runId, launchSecret };
  const runHookPayload = JSON.stringify(payload);
  if (Buffer.byteLength(runHookPayload, "utf8") > RUN_HOOK_PAYLOAD_MAX_BYTES) {
    throw createAdapterError(
      "unsupported-runtime-requirement",
      `The Lambda MicroVM run-hook payload exceeds the ${String(RUN_HOOK_PAYLOAD_MAX_BYTES)}-byte platform limit.`,
    );
  }
  return {
    imageIdentifier: options.image.imageArn,
    // Pinned, so a workspace cannot drift to a version activated after its build.
    imageVersion: options.image.imageVersion,
    executionRoleArn: config.executionRoleArn,
    ingressNetworkConnectors: [config.ingressNetworkConnector],
    ...(config.egressNetworkConnector === undefined
      ? {}
      : { egressNetworkConnectors: [config.egressNetworkConnector] }),
    // Idle detection counts inbound proxy traffic only, so a busy agent nobody is watching
    // looks idle; a capture executor must never be suspended by the platform's timer (its
    // liveness is a lease heartbeat the platform cannot see). Both windows equal the lifetime
    // cap: the idle policy can never fire before the VM ends anyway. Whether OMITTING the
    // policy disables idle suspension is unconfirmed, hence the explicit values.
    idlePolicy: {
      autoResumeEnabled: false,
      maxIdleDurationSeconds: config.maxDurationSeconds,
      suspendedDurationSeconds: config.maxDurationSeconds,
    },
    maximumDurationInSeconds: config.maxDurationSeconds,
    ...(config.logGroup === undefined
      ? {}
      : { logging: { cloudWatch: { logGroup: config.logGroup } } }),
    runHookPayload,
    clientToken: clientTokenForRun(runId),
  };
};

/** Backward-compatible MicroVM environment, shared with the native Boat adapter. */
export const microvmBootEnv = (
  input: Omit<MicrovmLaunchInput, "publication">,
  options: {
    readonly secretEnvFile: boolean;
    readonly dotfiles: boolean;
    readonly stopGraceMs?: number;
  },
): Record<string, string> =>
  nativeBootEnv(input, {
    ...options,
    secretEnvFilePath: SECRET_ENV_FILE_PATH,
    dotfilesArchivePath: DOTFILES_ARCHIVE_DIR,
  });

/** The endpoint as a bare host: the API returns a hostname, the SDK sample prepends https://. */
export const endpointHost = (endpoint: string): string =>
  endpoint
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");

const isEnded = (state: MicrovmDescription["state"]): boolean =>
  state === "TERMINATING" || state === "TERMINATED";

/** Below this length a value is not treated as a secret to redact (see `agent.mjs`). */
const MIN_REDACTED_LENGTH = 8;

/** A recovery the adapter could answer without restarting the VM. */
const answered = (result: RuntimeAdapterRecoverResult) => ({ kind: "answered", result }) as const;

/**
 * sealantd's last output as the guest reported it, fit for an error message: the launch's own
 * secrets redacted again here (the agent already does; this does not trust it to), control
 * characters other than newlines and tabs dropped, and bounded by the contract's limit.
 */
const reportableGuestOutput = (
  output: string | undefined,
  redactions: readonly string[],
): string | undefined => {
  if (output === undefined) return undefined;
  let text = output;
  for (const secret of [...redactions]
    .filter((value) => value.length >= MIN_REDACTED_LENGTH)
    .toSorted((a, b) => b.length - a.length)) {
    text = text.split(secret).join("[redacted]");
  }
  const printable = Array.from(text)
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code === 9 || code === 10 || (code >= 32 && code !== 127);
    })
    .join("")
    .slice(-DAEMON_EXIT_OUTPUT_MAX_CHARS)
    .trim();
  return printable === "" ? undefined : printable;
};

const describeEnded = (vm: MicrovmDescription): string =>
  vm.stateReason !== undefined && vm.stateReason.trim().length > 0
    ? `${vm.state}: ${vm.stateReason.trim()}`
    : vm.state;

/** What a launch has read and checked before it asks the platform for a VM. */
interface MicrovmLaunchPlan {
  readonly runId: string;
  readonly image: MicrovmLaunchInput["publication"]["image"];
  readonly secretEnv: Readonly<Record<string, string>> | undefined;
  readonly launchSecret: string;
  readonly dockerService: boolean;
  readonly request: AgentLaunchRequest;
}

export class MicrovmRuntimeAdapter implements RuntimeAdapter<MicrovmPublication> {
  readonly id = "microvm" as const;
  readonly removalFenceMs = MICROVM_REMOVAL_FENCE_MS;

  readonly #config: MicrovmRuntimeConfig;
  readonly #api: MicrovmApi;
  readonly #tokens: MicrovmEndpointTokens;
  readonly #fetch: typeof fetch;
  readonly #control: ControlChannel;
  readonly #pollIntervalMs: number;
  readonly #now: () => number;

  constructor(options: MicrovmRuntimeAdapterOptions) {
    this.#config = options.config;
    this.#api = options.api;
    this.#tokens = options.tokens;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#control = options.controlChannel;
    this.#pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.#now = options.now ?? Date.now;
  }

  get config(): MicrovmRuntimeConfig {
    return this.#config;
  }

  /** The token source; the worker shares it with its target derivation. */
  get tokens(): MicrovmEndpointTokens {
    return this.#tokens;
  }

  supports(input: RuntimeAdapterSupportInput): RuntimeAdapterSupport {
    return supportForMicrovm(this.#config, parseRuntimeAdapterSupportInput(input));
  }

  readonly launch = (
    input: MicrovmLaunchInput,
    hooks?: RuntimeAdapterLaunchHooks,
  ): Effect.Effect<RuntimeAdapterLaunchResult, RuntimeAdapterError> => {
    return Effect.gen({ self: this }, function* () {
      const parsed = yield* adapterSync(() => parseMicrovmLaunchInput(input));
      const planned = yield* adapterTry(() => this.#plan(parsed));
      return yield* this.#launchPlanned(parsed, planned, hooks);
    });
  };

  /** What a launch reads and checks before it asks for a VM: a problem here costs no VM. */
  async #plan(parsed: MicrovmLaunchInput): Promise<MicrovmLaunchPlan> {
    const support = this.supports({ blueprint: parsed.blueprint });
    if (!support.supported) {
      throw createAdapterError(support.reason, support.message);
    }
    const runId = parsed.runId;
    if (runId === undefined) {
      throw createAdapterError(
        "unsupported-runtime-requirement",
        "The microvm adapter needs launch.runId: the MicroVM is keyed on the run so a redelivered launch adopts instead of duplicating.",
      );
    }
    if (parsed.workspaceCloneAuth?.type === "file-ref") {
      throw createAdapterError(
        "unsupported-access-mode",
        "file-ref clone auth names a key file on the worker host; the microvm adapter only takes http-token auth.",
      );
    }
    const config = this.#config;
    // Read before anything is staged: a launch that names no MicroVM image must cost nothing.
    const image = parsed.publication.image;

    // Launch material: the sealed secret env (pass-through, or the host-staged boot file), and
    // any staged dotfiles, all inlined for one authenticated push. Read BEFORE RunMicrovm so a
    // staging problem never costs a VM.
    const secretEnv = parsed.secretEnv ?? (await readStagedSecretEnv(parsed.secretEnvDir));
    const dotfiles = await inlineDotfilesFromDir(parsed.dotfilesArchiveDir, "the microvm agent");
    const launchSecret = launchSecretForRun(config.controlBearerToken, runId);
    const dockerService = parsed.blueprint.tooling.services?.docker?.enabled === true;
    if (dockerService && secretEnv !== undefined) {
      const reservedDockerName = MICROVM_DOCKER_RESERVED_ENV_NAMES.find((name) =>
        Object.hasOwn(secretEnv, name),
      );
      if (reservedDockerName !== undefined) {
        throw createAdapterError(
          "unsupported-runtime-requirement",
          `The Docker-enabled MicroVM launch secret environment cannot set reserved variable ${reservedDockerName}.`,
        );
      }
    }
    const requestFields = {
      runId,
      controlToken: config.controlBearerToken,
      flushTimeoutMs: config.flushTimeoutMs,
      bootEnv: microvmBootEnv(parsed, {
        secretEnvFile: secretEnv !== undefined,
        dotfiles: dotfiles !== undefined,
        stopGraceMs: config.flushTimeoutMs,
      }),
      ...(secretEnv === undefined ? {} : { secretEnvJson: JSON.stringify(secretEnv) }),
      ...(dotfiles === undefined
        ? {}
        : { dotfiles: { manifestJson: dotfiles.manifestJson, archives: [...dotfiles.archives] } }),
    };
    const request: AgentLaunchRequest = dockerService
      ? {
          version: DOCKER_AGENT_CONTRACT_VERSION,
          ...requestFields,
          services: { docker: "required" },
        }
      : { version: AGENT_CONTRACT_VERSION, ...requestFields };
    return { runId, image, secretEnv, launchSecret, dockerService, request };
  }

  #launchPlanned(
    parsed: MicrovmLaunchInput,
    planned: MicrovmLaunchPlan,
    hooks: RuntimeAdapterLaunchHooks | undefined,
  ): Effect.Effect<RuntimeAdapterLaunchResult, RuntimeAdapterError> {
    const config = this.#config;
    const { runId, image, secretEnv, launchSecret, dockerService, request } = planned;
    return Effect.gen({ self: this }, function* () {
      const requestedAt = this.#now();
      const vm = yield* adapterTry((signal) =>
        this.#api.runMicrovm(
          buildRunInput(config, runId, launchSecret, {
            dockerService: dockerService ? "required" : "disabled",
            image,
          }),
          { signal },
        ),
      );
      const microvmId = vm.microvmId;
      // The token stays fresh until the launch ends, however it ends.
      const holding = yield* Scope.make();
      yield* this.#tokens.hold(microvmId).pipe(Scope.provide(holding));
      // RunMicrovm is idempotent on the run's client token: it answers with the SAME physical VM a
      // redelivered (or concurrent) launch of this run already booted, and nothing it answers says
      // whether this call created it. So from here the VM may already run sealantd and user code:
      // a capture VM is retained on any failure (review 5 #1). Only the platform's own word that
      // the VM ended (`TERMINATING`/`TERMINATED`, or unknown to it) lets the cleanup run: its disk
      // is gone with it. There is no platform proof of a fresh VM that never took a push, so the
      // pre-writer cleanup of the other adapters has no MicroVM counterpart.
      const platform = { ended: false };
      let endpointUrlForIdentity: string | undefined;
      const identity = (): RuntimeLaunchIdentity => ({
        adapter: this.id,
        resourceId: microvmId,
        reference: microvmId,
        ...(endpointUrlForIdentity === undefined ? {} : { endpoint: endpointUrlForIdentity }),
      });
      // Runs inside a finalizer when the launch was interrupted, so it carries its own bound.
      const cleanup = adapterTry(() =>
        this.#api
          .terminateMicrovm(microvmId, {
            signal: AbortSignal.timeout(MICROVM_TERMINATE_BOUND_MS),
          })
          .catch(() => undefined),
      ).pipe(Effect.andThen(this.#tokens.forget(microvmId)));
      return yield* Effect.gen({ self: this }, function* () {
        const deadline = this.#now() + config.readinessTimeoutMs;
        const running = yield* this.#awaitRunning(microvmId, runId, deadline, platform);
        const endpoint = running.endpoint ?? vm.endpoint;
        if (endpoint === undefined || endpoint.trim().length === 0) {
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `MicroVM ${microvmId} for run ${runId} is RUNNING but has no inbound endpoint; the image must run with an ingress connector (${config.ingressNetworkConnector}).`,
            ),
          );
        }
        const host = endpointHost(endpoint);
        endpointUrlForIdentity = `wss://${host}${AGENT_CONTROL_ROUTE}`;
        yield* reportStartedLaunch(hooks, {
          adapter: this.id,
          resourceId: microvmId,
          reference: microvmId,
          endpoint: endpointUrlForIdentity,
          deadline: microvmDeadline(running, vm, requestedAt, config.maxDurationSeconds),
        });
        yield* this.#pushLaunchMaterial(
          host,
          microvmId,
          runId,
          launchSecret,
          request,
          deadline,
          platform,
        );
        const target = this.#controlTarget(host, microvmId);
        const connection = yield* this.#awaitHealthy(
          target,
          host,
          microvmId,
          runId,
          dockerService,
          deadline,
          [config.controlBearerToken, ...Object.values(secretEnv ?? {})],
        );
        // The daemon answers: a writer can run in the VM from here. A capture-sourced launch that
        // fails past this point keeps the VM (`launch-retention.ts`); anything else is terminated.
        const endpointUrl = `wss://${host}${AGENT_CONTROL_ROUTE}`;
        const runtimeDeadline = microvmDeadline(
          running,
          vm,
          requestedAt,
          config.maxDurationSeconds,
        );
        return yield* completeReadyLaunch({
          blueprint: parsed.blueprint,
          identity: {
            adapter: this.id,
            resourceId: microvmId,
            reference: microvmId,
            endpoint: endpointUrl,
            deadline: runtimeDeadline,
          },
          hooks,
          steps: Effect.gen({ self: this }, function* () {
            if (parsed.credentialFiles !== undefined && parsed.credentialFiles.length > 0) {
              yield* connection.writeCredentialFiles(parsed.credentialFiles);
            }
            return {
              adapter: this.id,
              resourceId: microvmId,
              reference: microvmId,
              status: "ready" as const,
              endpoint: endpointUrl,
              deadline: runtimeDeadline,
            };
          }),
        });
      }).pipe(
        Effect.scoped,
        // The one preservation policy decides; a retained launch keeps the VM, and the endpoint
        // tokens its drain dials with. The VM exists (RunMicrovm answered it), so the policy is
        // always asked: `missing` only when the platform itself said it ended.
        Effect.catch((error) =>
          failLaunch({
            blueprint: parsed.blueprint,
            identity: identity(),
            runtime: platform.ended ? "missing" : "running",
            error,
            cleanup,
          }),
        ),
        // An interrupted launch (a shutdown, the job given up) or a defect gets the same policy;
        // every request it had in flight was aborted with its fiber, so nothing is sent after.
        Effect.onError((cause) =>
          Cause.hasFails(cause)
            ? Effect.void
            : abandonLaunch({
                blueprint: parsed.blueprint,
                identity: identity(),
                runtime: platform.ended ? "missing" : "running",
                cleanup,
              }),
        ),
        Effect.ensuring(Scope.close(holding, Exit.void)),
      );
    });
  }

  readonly stop = (
    input: RuntimeAdapterStopInput,
  ): Effect.Effect<RuntimeAdapterStopResult, RuntimeAdapterError> =>
    adapterTry((signal) => this.#stop(input, signal)).pipe(
      Effect.tap((stopped) => this.#tokens.forget(stopped.resourceId)),
    );

  async #stop(
    input: RuntimeAdapterStopInput,
    signal: AbortSignal | undefined,
  ): Promise<RuntimeAdapterStopResult> {
    const parsed = parseRuntimeAdapterStopInput(input);
    const microvmId = parsed.resourceId;
    // Both calls are bounded, so nothing of this removal is signed (and can act) past
    // `removalFenceMs` of it being issued. A failure before TerminateMicrovm was sent, or the
    // service's own refusal of its only request (it is sent once, never retried: review 10 #3),
    // is definitive (`removalRefused`); any other failure of it is an outcome nobody knows
    // (review 9 #5).
    let existing: MicrovmDescription | undefined;
    try {
      existing = await this.#api.getMicrovm(microvmId, {
        signal: boundedBy(MICROVM_STOP_READ_BOUND_MS, signal),
      });
    } catch (error) {
      throw removalRefused(
        Object.assign(
          createAdapterError(
            "adapter-unavailable",
            `Reading MicroVM ${microvmId} before terminating it failed; nothing was asked of the platform: ${describeError(error)}`,
          ),
          { cause: error },
        ),
      );
    }
    // The stop that INITIATES teardown reports "stopped"; any later one "not-found" (a
    // TERMINATING VM is one the platform is already tearing down). TerminateMicrovm is
    // idempotent on the platform, so the call below is safe either way.
    const alreadyEnded = existing === undefined || isEnded(existing.state);
    let terminated: "terminated" | "not-found";
    try {
      terminated = await this.#api.terminateMicrovm(microvmId, {
        signal: boundedBy(MICROVM_TERMINATE_BOUND_MS, signal),
      });
    } catch (error) {
      const failure = Object.assign(
        createAdapterError(
          "adapter-unavailable",
          `TerminateMicrovm for ${microvmId} failed: ${describeError(error)}`,
        ),
        { cause: error },
      );
      throw isServiceRefusal(error) ? removalRefused(failure) : failure;
    }
    const outcome = alreadyEnded || terminated === "not-found" ? "not-found" : "stopped";
    if (parsed.fence === true) {
      await this.#awaitTerminated(microvmId, signal);
    }
    return { adapter: this.id, resourceId: microvmId, outcome };
  }

  /**
   * Recover a retained capture VM whose daemon ended while the VM runs on (sealantd exited 75
   * after an incomplete final flush): its disk still holds the staging. The agent starts sealantd
   * again ON THAT DISK in recovery mode (`POST /sealant/recover`: every process the dead daemon
   * left is killed, then `sealantd boot --recovery` resumes its own staging without materializing
   * over it, runs no dotfiles, lifecycle step or harness, and admits nothing), handed the capture
   * token the executor was launched with; the adapter waits for the daemon to answer and the
   * caller drains it with a FINAL flush. A recovery boot that exits (75: another daemon holds the
   * disk, or the disk is not the head's continuation — an older daemon's disk is refused) fails
   * the attempt with its reason; the VM stays retained and is reported.
   *
   * A TERMINATED VM's disk is gone with it (`missing`): only the pre-deadline drain, and the
   * pre-deadline recovery of a retained VM, protect it. An agent without the route (an image built
   * before it) answers 404: `unsupported`, kept.
   */
  readonly recover = (
    input: RuntimeAdapterRecoverInput,
  ): Effect.Effect<RuntimeAdapterRecoverResult, RuntimeAdapterError> =>
    Effect.gen({ self: this }, function* () {
      const asked = yield* this.#askRecovery(input);
      if (asked.kind === "answered") return asked.result;
      const { host, runId, secretEnv } = asked;
      // The token stays fresh while the recovered daemon is waited for.
      const recovered = yield* this.#tokens
        .hold(input.resourceId)
        .pipe(
          Effect.andThen(
            this.#awaitRecovered(host, input.resourceId, runId, [
              this.#config.controlBearerToken,
              ...Object.values(secretEnv),
            ]),
          ),
          Effect.scoped,
        );
      return recovered === "ready"
        ? ({ outcome: "restarted" } satisfies RuntimeAdapterRecoverResult)
        : ({
            outcome: "nothing-to-save",
            detail: recovered.nothingToSave,
          } satisfies RuntimeAdapterRecoverResult);
    });

  /**
   * A recovery's reads and its request to the agent: what answers it at once, or the restarted
   * daemon to wait for.
   */
  #askRecovery(input: RuntimeAdapterRecoverInput): Effect.Effect<
    | { readonly kind: "answered"; readonly result: RuntimeAdapterRecoverResult }
    | {
        readonly kind: "restarted";
        readonly host: string;
        readonly runId: string;
        readonly secretEnv: Readonly<Record<string, string>>;
      },
    RuntimeAdapterError
  > {
    return Effect.gen({ self: this }, function* () {
      const microvmId = input.resourceId;
      const vm = yield* adapterTry((signal) =>
        this.#api.getMicrovm(microvmId, {
          signal: boundedBy(MICROVM_STOP_READ_BOUND_MS, signal),
        }),
      );
      if (vm === undefined || isEnded(vm.state)) {
        return answered({ outcome: "missing" });
      }
      const state = yield* this.inspect({ resourceId: microvmId });
      if (state.state === "running") {
        return answered({ outcome: "running" });
      }
      if (state.state === "missing") {
        return answered({ outcome: "missing" });
      }
      const runId = input.runId;
      const secretEnv = input.secretEnv;
      if (runId === undefined || secretEnv === undefined) {
        return answered({
          outcome: "unsupported",
          detail: `MicroVM ${microvmId} is still up but its daemon ended, and this recovery carries no capture token to boot it with; it is kept.`,
        });
      }
      const endpoint = vm.endpoint;
      if (endpoint === undefined || endpoint.trim().length === 0) {
        return yield* adapterFail(
          createAdapterError(
            "adapter-unavailable",
            `MicroVM ${microvmId} is RUNNING but has no inbound endpoint to reach its agent.`,
          ),
        );
      }
      const host = endpointHost(endpoint);
      const request: AgentRecoverRequest = {
        version: AGENT_RECOVER_CONTRACT_VERSION,
        runId,
        secretEnvJson: JSON.stringify(secretEnv),
      };
      const response = yield* this.#tokens.headers(microvmId).pipe(
        Effect.flatMap((tokenHeaders) =>
          Effect.tryPromise((signal) =>
            this.#fetch(`https://${host}${AGENT_RECOVER_ROUTE}`, {
              method: "POST",
              signal: boundedBy(MICROVM_AGENT_RECOVER_BOUND_MS, signal),
              headers: {
                ...tokenHeaders,
                authorization: `Bearer ${this.#config.controlBearerToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify(request),
            }),
          ),
        ),
        Effect.mapError(() =>
          runtimeAdapterError(
            createAdapterError(
              "adapter-unavailable",
              `Asking the agent of MicroVM ${microvmId} to restart sealantd in recovery mode failed: the endpoint request failed.`,
            ),
          ),
        ),
      );
      if (response.status === 404) {
        return answered({
          outcome: "unsupported",
          detail: `MicroVM ${microvmId} is still up but its daemon ended, and the agent in its image has no recovery route (the image predates it), so sealantd cannot be started again on its disk. It is kept until its platform deadline ends it.`,
        });
      }
      if (!response.ok) {
        return yield* adapterFail(
          createAdapterError(
            "adapter-unavailable",
            `The agent of MicroVM ${microvmId} refused to restart sealantd in recovery mode (HTTP ${String(response.status)}).`,
          ),
        );
      }
      const answer = yield* adapterTry(() => response.json()).pipe(
        Effect.flatMap((body) => Schema.decodeUnknownEffect(agentRecoverResponseSchema)(body)),
        Effect.mapError(runtimeAdapterError),
      );
      if (answer.outcome === "running") {
        return answered({ outcome: "running" });
      }
      if (answer.outcome === "nothing-to-save") {
        return answered({ outcome: "nothing-to-save", detail: nothingToSaveDetail(answer.detail) });
      }
      return { kind: "restarted" as const, host, runId, secretEnv };
    });
  }

  readonly inspect = (
    input: RuntimeAdapterInspectInput,
  ): Effect.Effect<RuntimeAdapterInspectResult, RuntimeAdapterError> =>
    Effect.gen({ self: this }, function* () {
      const vm = yield* adapterTry((signal) => this.#api.getMicrovm(input.resourceId, { signal }));
      if (vm === undefined) {
        return { state: "missing" } satisfies RuntimeAdapterInspectResult;
      }
      if (isEnded(vm.state)) {
        // The platform reports no exit code for a VM; the state reason is what it knows.
        return {
          state: "exited",
          detail: describeEnded(vm),
          platformEnded: true,
          platformState: vm.state,
        } satisfies RuntimeAdapterInspectResult;
      }
      let serviceFailure: string | undefined;
      if (vm.state === "RUNNING" && vm.endpoint !== undefined && vm.endpoint.trim().length > 0) {
        const health = yield* this.#agentHealth(endpointHost(vm.endpoint), input.resourceId);
        const failure = this.#guestFailure(health, false, [this.#config.controlBearerToken]);
        // Only the daemon's own exit ends the workspace. A guest Docker failure while sealantd is
        // up leaves the executor, its captures and every session on it intact: terminating the VM
        // for it would destroy unsaved work to punish a sidecar. It is reported, not acted on.
        if (failure !== undefined && failure.phase !== "docker") {
          // The daemon ended; the VM (and its disk) did not.
          return {
            state: "exited",
            ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }),
            detail: failure.message,
            platformEnded: false,
            platformState: vm.state,
          } satisfies RuntimeAdapterInspectResult;
        }
        serviceFailure = failure?.message;
      }
      const startedAt = vm.startedAt;
      const maxDurationSeconds = vm.maximumDurationInSeconds;
      return {
        state: "running",
        platformState: vm.state,
        ...(serviceFailure === undefined ? {} : { detail: serviceFailure }),
        ...(startedAt === undefined ? {} : { startedAt: startedAt.toISOString() }),
        ...(maxDurationSeconds === undefined ? {} : { maxDurationSeconds }),
        ...(startedAt === undefined || maxDurationSeconds === undefined
          ? {}
          : { deadline: new Date(startedAt.getTime() + maxDurationSeconds * 1000).toISOString() }),
      } satisfies RuntimeAdapterInspectResult;
    });

  /**
   * Poll-based: GetMicrovm per watched VM every `exitPollIntervalMs`, no overlapping ticks. There
   * is no event stream and no cheap enumeration, so the watch needs `resourceIds`; without them
   * it has nothing to poll and closes at once (the caller's `inspect` sweep covers the runtime).
   * The poll is a fiber of the caller's scope, so it logs and traces on the caller's services, and
   * closing the scope interrupts it with any GetMicrovm or health read in flight.
   */
  watchExits(input: RuntimeAdapterExitWatchInput): Effect.Effect<void, never, Scope.Scope> {
    const remaining = new Set(input.resourceIds ?? []);
    if (remaining.size === 0) {
      return Effect.void;
    }
    const tick = Effect.gen({ self: this }, function* () {
      for (const resourceId of Array.from(remaining)) {
        const inspected = yield* Effect.result(this.inspect({ resourceId }));
        if (Result.isFailure(inspected)) {
          yield* Effect.sync(() => input.onError?.(inspected.failure.cause, resourceId));
          continue;
        }
        const result = inspected.success;
        if (result.state !== "running") {
          remaining.delete(resourceId);
          yield* Effect.sync(() => input.onExit({ resourceId, result }));
        }
      }
    });
    const interval = this.#config.exitPollIntervalMs;
    const poll = Effect.gen(function* () {
      while (remaining.size > 0) {
        yield* Effect.sleep(interval);
        yield* tick;
      }
    }).pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logError("MicroVM exit watch stopped", cause),
      ),
    );
    return Effect.asVoid(Effect.forkScoped(poll));
  }

  #controlTarget(host: string, microvmId: string): SealantTarget {
    return {
      kind: "websocket",
      url: `wss://${host}${AGENT_CONTROL_ROUTE}`,
      auth: { bearerToken: this.#config.controlBearerToken },
      prepare: this.#tokens.connectMaterial(microvmId),
    };
  }

  /**
   * Bound `effect` by the launch's readiness deadline. The bound covers the whole step, the
   * request in flight included: when it fires the step's fiber is interrupted, which aborts that
   * request through its signal.
   */
  #withinDeadline<A, R>(
    deadline: number,
    timedOut: () => string,
  ): (
    effect: Effect.Effect<A, RuntimeAdapterError, R>,
  ) => Effect.Effect<A, RuntimeAdapterError, R> {
    return (effect) =>
      Effect.suspend(() =>
        Effect.timeoutOrElse(effect, {
          duration: Math.max(0, deadline - this.#now()),
          orElse: () => adapterFail(createAdapterError("adapter-unavailable", timedOut())),
        }),
      );
  }

  #awaitRunning(
    microvmId: string,
    runId: string,
    deadline: number,
    platform: { ended: boolean },
  ): Effect.Effect<MicrovmDescription, RuntimeAdapterError> {
    let lastState: string | undefined;
    const timedOut = () =>
      `MicroVM ${microvmId} for run ${runId} was not RUNNING within ${String(this.#config.readinessTimeoutMs)} ms (last state ${lastState ?? "unknown"}).`;
    return Effect.gen({ self: this }, function* () {
      for (;;) {
        const vm = yield* adapterTry((signal) => this.#api.getMicrovm(microvmId, { signal }));
        if (vm === undefined) {
          platform.ended = true;
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `MicroVM ${microvmId} for run ${runId} disappeared while starting.`,
            ),
          );
        }
        lastState = vm.state;
        if (vm.state === "RUNNING") {
          return vm;
        }
        if (isEnded(vm.state)) {
          platform.ended = true;
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `MicroVM ${microvmId} for run ${runId} ended before it became ready: ${describeEnded(vm)}.`,
            ),
          );
        }
        if (this.#now() > deadline) {
          return yield* adapterFail(createAdapterError("adapter-unavailable", timedOut()));
        }
        yield* Effect.sleep(this.#pollIntervalMs);
      }
    }).pipe(this.#withinDeadline(deadline, timedOut));
  }

  /**
   * Deliver the launch material to the agent. The endpoint routes only after the /run hook has
   * answered, and the proxy answers 502 while the agent is not yet reachable, so both a failed
   * fetch and a 502/503/504 are retried until the deadline; the VM's state is checked between
   * tries so a VM that died surfaces as such, not as a timeout. Every request and wait runs on
   * the launch's fiber: interrupting it aborts the POST in flight and sends no other.
   */
  #pushLaunchMaterial(
    host: string,
    microvmId: string,
    runId: string,
    launchSecret: string,
    request: AgentLaunchRequest,
    deadline: number,
    platform: { ended: boolean },
  ): Effect.Effect<void, RuntimeAdapterError> {
    const body = JSON.stringify(request);
    let lastError: string | undefined;
    const timedOut = () =>
      `MicroVM ${microvmId} for run ${runId} did not accept its launch material within ${String(this.#config.readinessTimeoutMs)} ms: ${lastError ?? "no response"}.`;
    return Effect.gen({ self: this }, function* () {
      for (;;) {
        // A token that cannot be minted yet is retried like an endpoint that does not answer.
        const response = yield* this.#tokens.headers(microvmId).pipe(
          Effect.mapError(runtimeAdapterError),
          Effect.flatMap((tokenHeaders) =>
            adapterTry((signal) =>
              this.#fetch(`https://${host}${AGENT_LAUNCH_ROUTE}`, {
                method: "POST",
                signal,
                headers: {
                  ...tokenHeaders,
                  authorization: `Bearer ${launchSecret}`,
                  "content-type": "application/json",
                },
                body,
              }),
            ),
          ),
          Effect.catch(() => {
            lastError = "the endpoint request failed";
            return Effect.succeed(undefined);
          }),
        );
        if (response !== undefined) {
          if (response.ok) {
            // "booting" and "already-booted" both continue to readiness.
            yield* adapterTry(() => response.json()).pipe(
              Effect.flatMap((answer) =>
                Schema.decodeUnknownEffect(agentLaunchResponseSchema)(answer),
              ),
              Effect.mapError(runtimeAdapterError),
            );
            return;
          }
          if (response.status === 409) {
            return; // an earlier delivery of this launch already booted the daemon: adopt.
          }
          if (![502, 503, 504].includes(response.status)) {
            return yield* adapterFail(
              createAdapterError(
                "adapter-unavailable",
                `Delivering launch material to MicroVM ${microvmId} for run ${runId} failed with HTTP ${String(response.status)}.`,
              ),
            );
          }
          lastError = `the endpoint answered ${response.status}`;
        }
        const vm = yield* adapterTry((signal) => this.#api.getMicrovm(microvmId, { signal }));
        if (vm === undefined || isEnded(vm.state)) {
          platform.ended = true;
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `MicroVM ${microvmId} for run ${runId} ended before it accepted its launch material: ${vm === undefined ? "gone" : describeEnded(vm)}.`,
            ),
          );
        }
        if (this.#now() > deadline) {
          return yield* adapterFail(createAdapterError("adapter-unavailable", timedOut()));
        }
        yield* Effect.sleep(this.#pollIntervalMs);
      }
    }).pipe(this.#withinDeadline(deadline, timedOut));
  }

  /** The agent's health, read with the VM's current endpoint token. */
  #agentHealth(
    host: string,
    microvmId: string,
  ): Effect.Effect<AgentHealthResponse, RuntimeAdapterError> {
    return this.#tokens.headers(microvmId).pipe(
      Effect.mapError(runtimeAdapterError),
      Effect.flatMap((headers) =>
        adapterTry((signal) => this.#readAgentHealth(host, microvmId, headers, signal)),
      ),
    );
  }

  async #readAgentHealth(
    host: string,
    microvmId: string,
    tokenHeaders: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<AgentHealthResponse> {
    let response: Response;
    try {
      response = await this.#fetch(`https://${host}${AGENT_HEALTH_ROUTE}`, {
        method: "GET",
        signal: boundedBy(MICROVM_AGENT_HEALTH_BOUND_MS, signal),
        headers: {
          ...tokenHeaders,
          authorization: `Bearer ${this.#config.controlBearerToken}`,
        },
      });
    } catch {
      throw new Error(`MicroVM ${microvmId} agent health request failed.`);
    }
    if ([200, 503].includes(response.status)) {
      const payload: unknown = await response.json().catch(() => undefined);
      const parsed = Schema.decodeUnknownResult(agentHealthResponseSchema)(payload);
      if (Result.isSuccess(parsed)) {
        return parsed.success;
      }
      // A proxy 503 may carry HTML or its own JSON. Without a valid agent body there is no
      // authenticated guest state to fail on. Keep the error sanitized and let readiness retry;
      // inspect propagates it as an observation error rather than inventing an exit.
      throw new Error(
        response.status === 503
          ? `MicroVM ${microvmId} agent health is not reachable through the endpoint yet (HTTP 503 without a valid health body).`
          : `MicroVM ${microvmId} agent health returned an invalid contract body.`,
      );
    }
    if (response.status === 502 || response.status === 504) {
      throw new Error(
        `MicroVM ${microvmId} agent health is not reachable through the endpoint yet (HTTP ${String(response.status)}).`,
      );
    }
    throw new Error(
      `MicroVM ${microvmId} agent health failed with HTTP ${String(response.status)} and no valid health body.`,
    );
  }

  #guestFailure(
    health: AgentHealthResponse,
    dockerRequired: boolean,
    redactions: readonly string[],
  ):
    | {
        readonly phase: "protocol" | "sealantd" | "docker";
        readonly message: string;
        readonly exitCode?: number;
        readonly failureReason?: MicrovmDockerFailureReason;
        readonly guestExitCode?: number | null;
        readonly guestSignal?: string | null;
      }
    | undefined {
    if (health.daemonExit !== undefined) {
      const signal = safeGuestSignal(health.daemonExit.signal);
      const signalText = signal === undefined ? "unrecognized" : String(signal);
      const output = reportableGuestOutput(health.daemonExit.output, redactions);
      return {
        phase: "sealantd",
        message: `sealantd in the MicroVM exited before the workspace stopped (code ${String(health.daemonExit.code)}, signal ${signalText}).${output === undefined ? "" : ` Its last output:\n${output}`}`,
        ...(health.daemonExit.code === null ? {} : { exitCode: health.daemonExit.code }),
        guestExitCode: health.daemonExit.code,
        ...(signal === undefined ? {} : { guestSignal: signal }),
      };
    }
    if ("version" in health && health.services.docker.status === "failed") {
      const docker = health.services.docker;
      const signal = safeGuestSignal(docker.signal);
      const signalText = signal === undefined ? "unrecognized" : String(signal);
      return {
        phase: "docker",
        message: `Guest-local Docker failed in the MicroVM (${docker.reason}; code ${String(docker.code)}, signal ${signalText}).`,
        ...(docker.code === null ? {} : { exitCode: docker.code }),
        failureReason: docker.reason,
        guestExitCode: docker.code,
        ...(signal === undefined ? {} : { guestSignal: signal }),
      };
    }
    if (dockerRequired && !("version" in health)) {
      return {
        phase: "protocol",
        message:
          "The Docker-enabled MicroVM answered with the legacy agent health contract; the configured image is not Docker-capable.",
      };
    }
    return undefined;
  }

  #awaitHealthy(
    target: SealantTarget,
    host: string,
    microvmId: string,
    runId: string,
    dockerRequired: boolean,
    deadline: number,
    redactions: readonly string[],
  ): Effect.Effect<ControlConnection, RuntimeAdapterError, Scope.Scope> {
    const timedOut = () =>
      `sealantd in MicroVM ${microvmId} did not become ready within ${String(this.#config.readinessTimeoutMs)} ms.`;
    return Effect.gen({ self: this }, function* () {
      while (this.#now() <= deadline) {
        const attempt = yield* Effect.result(
          this.#agentHealth(host, microvmId).pipe(
            Effect.flatMap((health) => {
              const failure = this.#guestFailure(health, dockerRequired, redactions);
              if (failure !== undefined) {
                return adapterFail(
                  new MicrovmGuestFailure(
                    failure.phase,
                    `MicroVM ${microvmId} for run ${runId} failed guest readiness: ${failure.message}`,
                    {
                      failureReason: failure.failureReason,
                      guestExitCode: failure.guestExitCode,
                      guestSignal: failure.guestSignal,
                    },
                  ),
                );
              }
              const dockerReady =
                !dockerRequired ||
                ("version" in health && health.services.docker.status === "ready");
              return health.booted && health.controlSocket && dockerReady
                ? connectHealthyControlChannel(this.#control, target)
                : Effect.succeed(undefined);
            }),
          ),
        );
        if (Result.isSuccess(attempt) && attempt.success !== undefined) return attempt.success;
        if (Result.isFailure(attempt) && attempt.failure.cause instanceof MicrovmGuestFailure)
          return yield* attempt.failure;
        const vm = yield* adapterTry((signal) => this.#api.getMicrovm(microvmId, { signal }));
        if (vm === undefined || isEnded(vm.state)) {
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `MicroVM ${microvmId} for run ${runId} ended before its control channel answered: ${vm === undefined ? "gone" : describeEnded(vm)}.`,
            ),
          );
        }
        yield* Effect.sleep(this.#pollIntervalMs);
      }
      return yield* adapterFail(createAdapterError("adapter-unavailable", timedOut()));
    }).pipe(this.#withinDeadline(deadline, timedOut));
  }

  /**
   * Wait for the daemon a recovery restarted to answer: its agent reports it up with its control
   * socket, and the control channel answers. A recovery boot that exits again fails the attempt
   * (the executor stays retained; the next attempt follows the backoff).
   */
  #awaitRecovered(
    host: string,
    microvmId: string,
    runId: string,
    redactions: readonly string[],
  ): Effect.Effect<"ready" | { readonly nothingToSave: string }, RuntimeAdapterError> {
    return Effect.gen({ self: this }, function* () {
      const deadline = this.#now() + this.#config.readinessTimeoutMs;
      const target = this.#controlTarget(host, microvmId);
      while (this.#now() <= deadline) {
        const attempt = yield* Effect.result(
          this.#agentHealth(host, microvmId).pipe(
            Effect.flatMap(
              (
                health,
              ): Effect.Effect<
                "ready" | { readonly nothingToSave: string } | undefined,
                RuntimeAdapterError
              > => {
                if (health.daemonExit?.code === SEALANTD_EXIT_NOTHING_TO_SAVE) {
                  // The recovery boot found nothing to save: it never materialized a capture.
                  return Effect.succeed({
                    nothingToSave: nothingToSaveDetail(health.daemonExit.output),
                  });
                }
                if (health.daemonExit !== undefined) {
                  const failure = this.#guestFailure(health, false, redactions);
                  return adapterFail(
                    new MicrovmGuestFailure(
                      "sealantd",
                      `The recovery boot of sealantd in MicroVM ${microvmId} for run ${runId} exited: ${failure?.message ?? "no detail"}`,
                      {},
                    ),
                  );
                }
                return health.booted && health.controlSocket
                  ? this.#control.health(target).pipe(Effect.as("ready" as const))
                  : Effect.succeed(undefined);
              },
            ),
          ),
        );
        if (Result.isSuccess(attempt) && attempt.success !== undefined) return attempt.success;
        if (Result.isFailure(attempt) && attempt.failure.cause instanceof MicrovmGuestFailure)
          return yield* attempt.failure;
        const vm = yield* adapterTry((signal) =>
          this.#api.getMicrovm(microvmId, callerBound(signal)),
        );
        if (vm === undefined || isEnded(vm.state)) {
          return yield* adapterFail(
            createAdapterError(
              "adapter-unavailable",
              `MicroVM ${microvmId} for run ${runId} ended before its recovered daemon answered: ${vm === undefined ? "gone" : describeEnded(vm)}.`,
            ),
          );
        }
        yield* Effect.sleep(this.#pollIntervalMs);
      }
      return yield* adapterFail(
        createAdapterError(
          "adapter-unavailable",
          `sealantd restarted in recovery mode in MicroVM ${microvmId} did not answer within ${String(this.#config.readinessTimeoutMs)} ms.`,
        ),
      );
    });
  }

  /** Fence: the VM must be TERMINATED (or gone) before a replacement may claim its worktree. */
  async #awaitTerminated(microvmId: string, signal: AbortSignal | undefined): Promise<void> {
    const deadline = this.#now() + this.#config.terminateTimeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      const vm = await this.#api.getMicrovm(microvmId, callerBound(signal));
      if (vm === undefined || vm.state === "TERMINATED") {
        return;
      }
      if (this.#now() > deadline) {
        throw createAdapterError(
          "adapter-unavailable",
          `MicroVM ${microvmId} was still ${vm.state} ${String(this.#config.terminateTimeoutMs)} ms after TerminateMicrovm; the fence is not confirmed.`,
        );
      }
      await sleep(this.#pollIntervalMs, signal);
    }
  }
}

/** The host-staged boot file (`launch-material.ts`), when the stager did not pass it through. */
const readStagedSecretEnv = async (
  secretEnvDir: string | undefined,
): Promise<Record<string, string> | undefined> => {
  if (secretEnvDir === undefined) {
    return undefined;
  }
  const raw = await readFile(path.join(secretEnvDir, "env.json"), "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${secretEnvDir}/env.json is not valid JSON.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${secretEnvDir}/env.json is not a JSON object.`);
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      throw new Error(`${secretEnvDir}/env.json entry ${key} is not a string.`);
    }
    env[key] = value;
  }
  return env;
};
