/**
 * The workspace worker: what it runs workspaces on (the assembly), the job consumers that act on
 * the queue, and the sweeps that converge what the consumers left. Each is a layer of the worker's
 * root (`worker-layer.ts`), so their lifecycles are their scopes:
 *
 * - The assembly is four pieces under `workspaces/`: how the worker reaches daemons (`targets/`),
 *   its resource reconciler (`resources/`), the runtimes it builds and runs on (`runtimes/`, over
 *   the worker's resource host and its Boat, two layers below) and its stops (`stops/`).
 * - {@link ConsumersLayer} and {@link SweepsLayer} depend on it, so they are released first: every
 *   consumer stops fetching at once and waits for the delivery in hand, and every sweep is
 *   interrupted, before the assembly goes, and Boat only after it (a handler in flight reaches Boat
 *   for launches, stops and drains).
 */
import {
  ComputeNodeTunnelsRepo,
  type ConnectedAccount,
  ConnectedAccountRepo,
  type ControlPlaneEventBus,
  type ResourceDomainRepo,
  type ResourceInstanceRepo,
  type ResourceLinkRepo,
  type ResourceNetworkRepo,
  SealantDB,
  WorkspaceEgressRepo,
} from "@sealant/db";
import { JobQueue, type JobQueueConsumerStartError } from "@sealant/jobs";
import { logFailure } from "@sealant/observability";
import { deleteExpiredRunRecords } from "@sealant/telemetry";
import {
  declaredRecoveryBootImages,
  BOAT_RESOURCE_PASS,
  boatAllocationObligations,
  boatConvergenceObligations,
  boatKeptReports,
  boatResourceObligations,
  type BoatSharedStop,
  consumeBoatResourceLinkJobs,
  consumeCredentialRefreshJobs,
  consumeRunExecJobs,
  consumeWorkspaceBuildJobs,
  consumeWorkspaceLifecycleJobs,
  EGRESS_PROXY_HEARTBEAT_MS,
  type PlacementSweepBackoff,
  preserveBeforeDeadlineEffect,
  processWorkspaceBuildJobEffect,
  reapExpiredWorkspacesEffect,
  reapHostVmBaseImagesEffect,
  reapOrphanedKubernetesResourcesEffect,
  reapStaleWorkspaceBuildJobsEffect,
  reapWorkspaceImagesEffect,
  reconcileRuntimeExitsEffect,
  recoverRetainedExecutorsEffect,
  sweepCredentialPlacements,
  sweepEgressProxies,
  publishRunExecWakeUp,
  sweepRunExecJobRows,
  sweepStaleBuildContexts,
  watchRuntimeExitsEffect,
  publishWorkspaceBuildJobRequested,
  workspaceBuildJobRequestedMessageKind,
  runtimeCallError,
} from "@sealant/workspaces";
import { captureServices } from "@sealant/workspaces";
import {
  Clock,
  Duration,
  Effect,
  FiberSet,
  Layer,
  Option,
  Queue,
  Schedule,
  type Scope,
  Semaphore,
} from "effect";

import type { WorkerServices } from "../data-access.js";
import { WorkerCredentialCipher, WorkerSettings } from "../settings/service.js";
import type { BoatWorkerServices } from "./boat-assembly.js";
import { BoatImageReaper } from "./boat/image-reaper/service.js";
import { BoatKeyChecks } from "./boat/key-checks/service.js";
import { BoatLaunching } from "./boat/launching/service.js";
import { BoatAccountRemovals } from "./boat/removals/service.js";
import { BoatRunSweeps } from "./boat/run-sweeps/service.js";
import type { BoatWorkerStack } from "./boat/shared.js";
import { BoatWalletResolver } from "./boat/wallets/service.js";
import { boundLifecycleStop } from "./lifecycle-stop.js";
import { processRunExecDispatchEffect, processRunExecJobEffect } from "./process-run-exec-job.js";
import { reapStrandedRunsEffect } from "./reap-stranded-runs.js";
import { AGENT_SESSION_REFRESH_INTERVAL_MS } from "./refresh-agent-sessions.js";
import {
  ANTIGRAVITY_SESSION_REFRESH_INTERVAL_MS,
  refreshAntigravityLogin,
  refreshAntigravitySessionCredentials,
} from "./refresh-antigravity-sessions.js";
import {
  CODEX_SESSION_REFRESH_INTERVAL_MS,
  refreshCodexSessionCredentials,
} from "./refresh-codex-sessions.js";
import { refreshOpencodeSessionCredentials } from "./refresh-opencode-sessions.js";
import { refreshPiSessionCredentials } from "./refresh-pi-sessions.js";
import { fromEffect, fromPromise, observedPass, sweep } from "./sweep.js";
import * as WorkspaceResourcesLayer from "./workspaces/resources/layer.js";
import { WorkspaceResources } from "./workspaces/resources/service.js";
import * as WorkspaceRuntimesLayer from "./workspaces/runtimes/layer.js";
import { WorkspaceRuntimes } from "./workspaces/runtimes/service.js";
import {
  LIFECYCLE_STOP_DRAIN_BUDGET_MS,
  RETAINED_LAUNCH_DRAIN_BUDGET_MS,
  type WorkspaceAssemblyError,
} from "./workspaces/shared.js";
import * as WorkspaceStopsLayer from "./workspaces/stops/layer.js";
import { WorkspaceStops } from "./workspaces/stops/service.js";
import * as WorkspaceTargetsLayer from "./workspaces/targets/layer.js";
import { WorkspaceTargets } from "./workspaces/targets/service.js";

// Build scratch older than this is a leftover, never a build in flight.
const STALE_BUILD_CONTEXT_AGE_MS = 6 * 60 * 60 * 1000;
const IMAGE_RETENTION_BOOT_DELAY = Duration.seconds(30);
/** Run-record retention runs hourly, its first pass five minutes after boot. */
const RECORD_RETENTION_BOOT_DELAY = Duration.minutes(5);
const RECORD_RETENTION_INTERVAL = Duration.hours(1);
/**
 * The stranded-run reaper's pause between passes: well inside a run's lease (`RUN_EXEC_LEASE`), so
 * a lost worker's run is failed within about a lease and a half of its last renewal.
 */
const STRANDED_RUN_REAPER_INTERVAL = Duration.seconds(30);
/** The run-exec job sweep runs hourly, its first pass a minute after boot. */
const RUN_EXEC_JOB_SWEEP_BOOT_DELAY = Duration.minutes(1);
const RUN_EXEC_JOB_SWEEP_INTERVAL = Duration.hours(1);
/**
 * How many retained-executor recovery sweeps may run at once (review 9 #8). Each executor's
 * attempt holds its own recovery claim, so overlapping sweeps never recover one executor twice.
 */
const MAX_OVERLAPPING_RECOVERY_SWEEPS = 4;
const BOAT_SWEEP_INTERVAL = Duration.seconds(30);
const BOAT_LAUNCH_REPORT_INTERVAL = Duration.minutes(1);
const BOAT_KEY_REFRESH_INTERVAL = Duration.hours(1);
const BOAT_IMAGE_RETENTION_BOOT_DELAY = Duration.minutes(1);
const PLACEMENT_SWEEP_INTERVAL = Duration.seconds(30);
/**
 * How many asked-for refreshes run at once. Each runs `agy` for a few seconds; a burst of homes put
 * for different people should not wait on one another, nor start a CLI per home at once.
 */
const CREDENTIAL_REFRESH_JOB_CONCURRENCY = 4;

/** The assembly's pieces, which the consumers and sweeps below yield. */
export type WorkspaceAssemblyServices =
  | WorkspaceRuntimes
  | WorkspaceTargets
  | WorkspaceStops
  | WorkspaceResources;

/**
 * The assembly over the worker's resource host, the one Boat provides too. Each piece provides the
 * pieces it uses, the same layer consts, so the graph builds each piece once.
 */
export const layer: Layer.Layer<
  WorkspaceAssemblyServices,
  WorkspaceAssemblyError,
  | WorkerSettings
  | WorkerCredentialCipher
  | ControlPlaneEventBus
  | SealantDB
  | ResourceInstanceRepo
  | ResourceLinkRepo
  | ResourceNetworkRepo
  | ResourceDomainRepo
  | BoatLaunching
  | BoatRunSweeps
  | WorkerServices
> = Layer.mergeAll(
  WorkspaceRuntimesLayer.layer,
  WorkspaceTargetsLayer.layer,
  WorkspaceStopsLayer.layer,
  WorkspaceResourcesLayer.layer,
);

// ---------------------------------------------------------------------------------------------
// Job consumers
// ---------------------------------------------------------------------------------------------

type ConsumerRequirements =
  | WorkspaceRuntimes
  | WorkspaceTargets
  | WorkspaceStops
  | BoatRunSweeps
  | WorkerSettings
  | WorkerCredentialCipher
  | WorkerServices
  | JobQueue;

/**
 * One consumer layer. `start` reads what its consumer uses, then gives the effect that starts it.
 * Each delivery is handled on the root's services and observers, the context the consumer captured
 * as it started, as one root fiber per delivery: pg-boss awaits it, and the release below waits for
 * it. Succeeding completes the delivery; failing dead-letters it (no retries). Failures are recorded
 * on the domain rows by the handlers themselves.
 */
const consumerLayer = <R>(
  start: Effect.Effect<
    Effect.Effect<void, JobQueueConsumerStartError, WorkerServices | JobQueue | Scope.Scope>,
    never,
    R
  >,
): Layer.Layer<never, JobQueueConsumerStartError, R | WorkerServices | JobQueue> =>
  Layer.effectDiscard(Effect.flatten(start));

const BuildConsumer = consumerLayer(
  Effect.gen(function* () {
    const env = yield* WorkerSettings;
    const options = yield* buildOptions;
    return consumeWorkspaceBuildJobs({
      concurrency: env.WORKSPACE_BUILD_QUEUE_PREFETCH,
      onMessage: ({ message, span }) =>
        processWorkspaceBuildJobEffect({
          ...options,
          jobId: message.jobId,
        }).pipe(
          Effect.tapCause((cause) =>
            Effect.logError("Workspace build job failed", cause).pipe(
              Effect.annotateLogs({ jobId: message.jobId }),
            ),
          ),
          Effect.withParentSpan(span),
          Effect.asVoid,
        ),
    });
  }),
);

// Run-exec consumer: execute harness runs and deterministic check runs server-side (docker-exec +
// telemetry ingest), so the SDK can be a thin HTTP client. The API commits a run's dispatch with
// the run when it is created with a `command` (harness framing), via execWorkspace (`commands`,
// exec framing) or for dotfiles, then wakes a worker here; an older API's whole-command messages
// are drained too.
const RunExecConsumer = consumerLayer(
  Effect.gen(function* () {
    const env = yield* WorkerSettings;
    const { targetOptions } = yield* WorkspaceTargets;
    return consumeRunExecJobs({
      concurrency: env.RUN_EXEC_QUEUE_CONCURRENCY,
      onWakeUp: ({ message, span }) =>
        processRunExecDispatchEffect({
          runId: message.runId,
          workerId: env.WORKER_ID,
          targetOptions,
        }).pipe(
          Effect.tapCause((cause) =>
            Effect.logError("Run exec dispatch failed", cause).pipe(
              Effect.annotateLogs({ runId: message.runId }),
            ),
          ),
          Effect.withParentSpan(span),
        ),
      onMessage: ({ message, span }) =>
        processRunExecJobEffect({
          runId: message.runId,
          ...(message.command === undefined ? {} : { command: message.command }),
          ...(message.commands === undefined ? {} : { commands: message.commands }),
          ...(message.dotfiles === undefined ? {} : { dotfiles: message.dotfiles }),
          ...(message.user === undefined ? {} : { user: message.user }),
          ...(message.checkedExecutorRunId === undefined
            ? {}
            : { checkedExecutorRunId: message.checkedExecutorRunId }),
          targetOptions,
        }).pipe(
          Effect.tapCause((cause) =>
            Effect.logError("Run exec job failed", cause).pipe(
              Effect.annotateLogs({ runId: message.runId }),
            ),
          ),
          Effect.withParentSpan(span),
        ),
    });
  }),
);

// Lifecycle consumer: execute workspace stop requests (user stop, restart's stop half) — remove the
// container via the runtime adapter and record the terminal "stopped" state. Runtime mutations stay
// in the worker so the API never needs a Docker socket.
const LifecycleConsumer = consumerLayer(
  Effect.gen(function* () {
    const env = yield* WorkerSettings;
    const stops = yield* WorkspaceStops;
    return consumeWorkspaceLifecycleJobs({
      concurrency: env.WORKSPACE_BUILD_QUEUE_PREFETCH,
      onMessage: ({ message, span }) =>
        boundLifecycleStop(
          stops.stop(
            {
              ...stops.stopBase,
              workspaceId: message.workspaceId,
              runId: message.runId,
              stopReason: message.stopReason,
            },
            {
              budgetMs: LIFECYCLE_STOP_DRAIN_BUDGET_MS,
              label: "lifecycle stop",
            },
            span,
          ),
        ).pipe(
          Effect.tap((outcome) =>
            Option.isSome(outcome) && outcome.value === "stopped"
              ? Effect.void
              : // The stop intent is durable (a stopped workspace is `stranded` to the reaper, a
                // replaced run `superseded`): the reaper finishes the drain and the stop.
                Effect.logWarning(
                  "Workspace stop deferred to the reaper: capture work not yet confirmed saved",
                ).pipe(
                  Effect.annotateLogs({
                    outcome: Option.getOrElse(outcome, () => "overran" as const),
                  }),
                ),
          ),
          Effect.tapCause((cause) => Effect.logError("Workspace stop failed", cause)),
          Effect.annotateLogs({
            workspaceId: message.workspaceId,
            runId: message.runId,
          }),
          Effect.asVoid,
        ),
    });
  }),
);

// A link written or removed for a live Boat run is applied when the API says so, not at the run's
// next visit by the Boat sweep. The sweep is the fallback: a delivery that is lost, or that finds
// the run not ready to configure, is completed and nothing is retried.
const BoatLinkConsumer: Layer.Layer<never, JobQueueConsumerStartError, ConsumerRequirements> =
  Layer.unwrap(
    Effect.map(BoatRunSweeps, (sweeps) => {
      const applyLink = Option.getOrUndefined(sweeps)?.applyLink;
      return applyLink === undefined
        ? Layer.empty
        : consumerLayer(
            Effect.sync(() =>
              consumeBoatResourceLinkJobs({
                concurrency: BOAT_RESOURCE_PASS.linkJobs,
                onMessage: ({ message }) =>
                  fromEffect("boat_resource_link", applyLink(message.runId)).pipe(
                    Effect.tap((outcome) =>
                      outcome === "configured"
                        ? Effect.void
                        : Effect.logInfo("Boat resource link left to the sweep").pipe(
                            Effect.annotateLogs({ outcome }),
                          ),
                    ),
                    Effect.tapError((error) =>
                      Effect.logError(
                        "Boat resource link job failed; the sweep applies the link",
                        error.cause,
                      ),
                    ),
                    Effect.annotateLogs({
                      workspaceId: message.workspaceId,
                      runId: message.runId,
                    }),
                    Effect.asVoid,
                  ),
              }),
            ),
          );
    }),
  );

/**
 * Every consumer, each in a layer of its own: `mergeAll` releases siblings in parallel, so on
 * shutdown every consumer stops fetching at once and each waits for its delivery in hand. One after
 * another, the later ones would keep taking deliveries while the first drained.
 */
// A login the API just put into a home is refreshed when the API says so, if it is about to expire,
// not at the sweep's next pass a minute later. The sweep is the fallback: a delivery that is lost
// or fails costs that minute. Without a credentials key no login was put, and nothing consumes.
const CredentialRefreshConsumer: Layer.Layer<
  never,
  JobQueueConsumerStartError,
  ConsumerRequirements
> = Layer.unwrap(
  Effect.gen(function* () {
    const credentialCipher = Option.getOrUndefined(yield* WorkerCredentialCipher);
    if (credentialCipher === undefined) return Layer.empty;
    const env = yield* WorkerSettings;
    const { targetOptions } = yield* WorkspaceTargets;
    const options = {
      credentialCipher,
      targetOptions,
      ...(env.ANTIGRAVITY_CLI_PATH === undefined
        ? {}
        : { antigravityCliPath: env.ANTIGRAVITY_CLI_PATH }),
    };
    return consumerLayer(
      Effect.sync(() =>
        consumeCredentialRefreshJobs({
          concurrency: CREDENTIAL_REFRESH_JOB_CONCURRENCY,
          onMessage: ({ message, span }) =>
            Effect.gen(function* () {
              const account = yield* (yield* ConnectedAccountRepo).getById(
                message.connectedAccountId,
              );
              if (account === undefined || account.provider !== "antigravity") return;
              yield* refreshAntigravityLogin(options, account);
            }).pipe(
              Effect.tapCause((cause) =>
                Effect.logError("Credential refresh job failed; the sweep refreshes it", cause),
              ),
              Effect.annotateLogs({ connectedAccountId: message.connectedAccountId }),
              Effect.withParentSpan(span),
            ),
        }),
      ),
    );
  }),
);

export const ConsumersLayer: Layer.Layer<never, JobQueueConsumerStartError, ConsumerRequirements> =
  Layer.mergeAll(
    BuildConsumer,
    RunExecConsumer,
    LifecycleConsumer,
    BoatLinkConsumer,
    CredentialRefreshConsumer,
  );

/** The build pipeline's options, shared by the consumer and the reaper that re-drives it. */
const buildOptions = Effect.gen(function* () {
  const env = yield* WorkerSettings;
  const runtimes = yield* WorkspaceRuntimes;
  const stops = yield* WorkspaceStops;
  const credentialCipher = Option.getOrUndefined(yield* WorkerCredentialCipher);
  const { targetOptions } = yield* WorkspaceTargets;
  // A launch refreshes an Antigravity login about to expire as the sweep would, on the root's
  // services: the sweep refreshes only logins in use, and this one is not yet.
  const workerServices = yield* captureServices<WorkerServices>();
  const refreshAntigravity =
    credentialCipher === undefined
      ? {}
      : {
          refreshAntigravityLogin: (account: ConnectedAccount) =>
            refreshAntigravityLogin(
              {
                credentialCipher,
                targetOptions,
                ...(env.ANTIGRAVITY_CLI_PATH === undefined
                  ? {}
                  : { antigravityCliPath: env.ANTIGRAVITY_CLI_PATH }),
              },
              account,
            ).pipe(Effect.asVoid, Effect.provideContext(workerServices)),
        };
  return {
    workerId: env.WORKER_ID,
    leaseDurationMs: env.WORKSPACE_BUILD_JOB_LEASE_DURATION_MS,
    imageBuildMaxMs: env.WORKSPACE_IMAGE_BUILD_MAX_MS,
    launchLeaseMs: env.WORKSPACE_LAUNCH_LEASE_MS,
    preservationLeadMs: env.WORKSPACE_CAPTURE_DEADLINE_LEAD_MS,
    runtimes: runtimes.runtimes,
    defaultRuntimeAdapterId: env.DEFAULT_RUNTIME_ADAPTER,
    gitHubSourceIntegration: runtimes.gitHubSourceIntegration,
    registryClient: runtimes.registryClient,
    ...(credentialCipher === undefined ? {} : { credentialCipher }),
    ...refreshAntigravity,
    ...(runtimes.launchMaterialStager === undefined
      ? {}
      : { launchMaterialStager: runtimes.launchMaterialStager }),
    recoveryBootImages: declaredRecoveryBootImages(env),
    onLaunchRetained: stops.onLaunchRetained,
    onLaunchStopRequested: stops.onLaunchStopRequested,
  };
});

// ---------------------------------------------------------------------------------------------
// Sweeps
// ---------------------------------------------------------------------------------------------

type SweepRequirements =
  | WorkspaceRuntimes
  | WorkspaceTargets
  | WorkspaceStops
  | WorkspaceResources
  | BoatWorkerServices
  | WorkerSettings
  | WorkerCredentialCipher
  | SealantDB
  | WorkerServices
  | JobQueue;

/** The sweeps every workspace worker runs, whatever its runtimes. */
const RuntimeSweeps = Layer.effectDiscard(
  Effect.gen(function* () {
    const env = yield* WorkerSettings;
    const runtimes = yield* WorkspaceRuntimes;
    const { drainTargetOptions } = yield* WorkspaceTargets;
    const drain = (yield* WorkspaceStops).captureDrain;
    // The redrive and the wake-ups below are callbacks the reapers run on their own services.
    const jobs = yield* JobQueue;
    const onQueue = <A, E>(effect: Effect.Effect<A, E, JobQueue>) =>
      Effect.provideService(effect, JobQueue, jobs);
    const credentialCipher = Option.getOrUndefined(yield* WorkerCredentialCipher);
    const options = yield* buildOptions;
    const lifecycle = {
      runtimeAdapters: runtimes.runtimeAdapters,
      targetOptions: drainTargetOptions,
      captureDrain: drain,
      ...(runtimes.launchMaterialStager === undefined
        ? {}
        : { launchMaterialStager: runtimes.launchMaterialStager }),
    };
    const cipher = credentialCipher === undefined ? {} : { credentialCipher };

    // The reaper re-drives the same pipeline as the consumer, so it takes the same registered
    // runtimes: a reaped job builds with the same builder a first delivery would.
    yield* sweep(
      "build_job_reaper",
      {
        every: env.WORKSPACE_BUILD_JOB_REAPER_INTERVAL_MS,
        firstAfter: env.WORKSPACE_BUILD_JOB_REAPER_INTERVAL_MS,
      },
      // A recoverable job goes back to the build queue, so the build consumers (at most their
      // prefetch at once) run it, never the reaper beside them.
      reapStaleWorkspaceBuildJobsEffect({
        ...options,
        redrive: (jobId) =>
          fromEffect(
            "build_job_redrive",
            onQueue(
              publishWorkspaceBuildJobRequested({
                kind: workspaceBuildJobRequestedMessageKind,
                jobId,
              }),
            ),
          ),
      }),
    );

    // Stranded runs: a run whose worker was lost is failed (never started again), and a dispatch
    // whose wake-up was lost is woken again. Its first pass at start, so a restarted worker
    // settles what its last life left at once.
    yield* sweep(
      "stranded_run_reaper",
      { every: STRANDED_RUN_REAPER_INTERVAL },
      reapStrandedRunsEffect({
        wake: (runId, trace) =>
          fromEffect("stranded_run_wake", onQueue(publishRunExecWakeUp(runId, trace))),
      }).pipe(
        Effect.tap((report) =>
          report.workerLost + report.woken + report.neverClaimed > 0
            ? Effect.logInfo("Stranded-run reaper").pipe(Effect.annotateLogs({ ...report }))
            : Effect.void,
        ),
      ),
    );

    // Expiry reaper: stop live runtimes whose workspace TTL elapsed (and stranded containers whose
    // stop was lost), so a self-host install doesn't accumulate dead containers. On Kubernetes,
    // objects that outlived their runtime instance row go too, through the one preservation
    // policy: a capture Pod goes only with evidence it may.
    const kubernetesAdapter = runtimes.kubernetesAdapter;
    yield* sweep(
      "expiry_reaper",
      {
        every: env.WORKSPACE_EXPIRY_REAPER_INTERVAL_MS,
        firstAfter: env.WORKSPACE_EXPIRY_REAPER_INTERVAL_MS,
      },
      Effect.all(
        [
          kubernetesAdapter === undefined
            ? Effect.void
            : observedPass(
                "kubernetes_orphan_reaper",
                reapOrphanedKubernetesResourcesEffect({
                  adapter: kubernetesAdapter,
                  ledger: drain.ledger,
                }),
              ),
          observedPass(
            "workspace_expiry",
            reapExpiredWorkspacesEffect({
              runtimeAdapters: runtimes.runtimeAdapters,
              targetOptions: drainTargetOptions,
              captureDrain: drain,
            }),
          ),
        ],
        { concurrency: "unbounded", discard: true },
      ),
    );

    // Deadline preservation: a runtime with its own lifetime (a MicroVM's maximum duration) gets
    // its final drain and a planned stop early enough to finish before the platform ends it.
    yield* sweep(
      "deadline_preservation",
      {
        every: env.WORKSPACE_CAPTURE_DEADLINE_SWEEP_INTERVAL_MS,
        firstAfter: env.WORKSPACE_CAPTURE_DEADLINE_SWEEP_INTERVAL_MS,
      },
      preserveBeforeDeadlineEffect({
        ...lifecycle,
        ...cipher,
        deadline: {
          leadMs: env.WORKSPACE_CAPTURE_DEADLINE_LEAD_MS,
          watchWindowMs: env.WORKSPACE_CAPTURE_DEADLINE_WATCH_MS,
        },
      }),
    );

    // Exit reconciler: a runtime that dies on its own (`docker kill`, OOM, node loss) is recorded
    // `failed` with its exit code instead of staying `ready` until a client probes it. Docker
    // (`docker events`) and Kubernetes (a Pod watch) push exits as they happen; the poll is the
    // convergence net behind those streams. The first pass runs at boot so a restart catches up.
    yield* sweep(
      "exit_reconciler",
      { every: env.WORKSPACE_RUNTIME_EXIT_POLL_INTERVAL_MS },
      reconcileRuntimeExitsEffect(lifecycle),
    );
    // The pushed exits, each checked on this graph's services and observers.
    yield* watchRuntimeExitsEffect(lifecycle);
  }),
);

/**
 * Recovery of retained executors: a capture executor kept because its disk holds work not
 * confirmed saved is restarted on its own disk where the runtime can (Docker), drained with a FINAL
 * flush and only then removed; elsewhere it is reported and kept. A pass runs as soon as an
 * executor is recorded retained, and every WORKSPACE_RECOVERY_SWEEP_INTERVAL_MS for attempts that
 * fall due. Passes may overlap, up to {@link MAX_OVERLAPPING_RECOVERY_SWEEPS} (review 9 #8): each
 * executor's attempt holds its own recovery claim, so a pass busy with one slow attempt never keeps
 * another executor's first attempt waiting. At most one pass waits for a slot; asks that arrive
 * meanwhile are folded into it.
 */
const RecoverySweep = Layer.effectDiscard(
  Effect.gen(function* () {
    const env = yield* WorkerSettings;
    const runtimes = yield* WorkspaceRuntimes;
    const { drainTargetOptions } = yield* WorkspaceTargets;
    const stops = yield* WorkspaceStops;
    const credentialCipher = Option.getOrUndefined(yield* WorkerCredentialCipher);
    const slots = yield* Semaphore.make(MAX_OVERLAPPING_RECOVERY_SWEEPS);
    const passes = yield* FiberSet.make();
    // Executors recorded retained since the last pass began: the next pass takes exactly them.
    const justRetained = new Set<string>();
    let waiting = false;
    const pass = Effect.suspend(() => {
      waiting = false;
      const runIds = justRetained.size === 0 ? undefined : [...justRetained];
      justRetained.clear();
      return recoverRetainedExecutorsEffect({
        runtimeAdapters: runtimes.runtimeAdapters,
        targetOptions: drainTargetOptions,
        // A restarted executor boots again: its capture token is unsealed and staged where it was
        // created to read it.
        ...(credentialCipher === undefined ? {} : { credentialCipher }),
        ...(runtimes.launchMaterialStager === undefined
          ? {}
          : { launchMaterialStager: runtimes.launchMaterialStager }),
        captureDrain: stops.captureDrain,
        ...(runIds === undefined ? {} : { runIds }),
      });
    });
    const ask = Effect.suspend(() => {
      if (waiting) return Effect.void;
      waiting = true;
      return FiberSet.run(passes, Semaphore.withPermits(slots, 1)(observedPass("recovery", pass)));
    }).pipe(Effect.asVoid);

    yield* Queue.take(stops.retained).pipe(
      Effect.tap((runId) => Effect.sync(() => justRetained.add(runId))),
      Effect.andThen(ask),
      Effect.forever,
      // Ends only on a defect, which leaves retained launches to the tick below: said, not silent.
      logFailure("Workspace recovery stopped taking retained launches"),
      Effect.forkScoped,
    );
    yield* sweep(
      "recovery_tick",
      {
        every: env.WORKSPACE_RECOVERY_SWEEP_INTERVAL_MS,
        firstAfter: env.WORKSPACE_RECOVERY_SWEEP_INTERVAL_MS,
      },
      ask,
    );
  }),
);

/** Stores, retention and credentials: what keeps the install's rows and disks in bounds. */
const RetentionSweeps = Layer.effectDiscard(
  Effect.gen(function* () {
    const env = yield* WorkerSettings;
    const db = yield* SealantDB;
    const runtimes = yield* WorkspaceRuntimes;
    const { targetOptions, pairedNodeTunnelManager } = yield* WorkspaceTargets;
    const tunnelsRepo = yield* ComputeNodeTunnelsRepo;
    // Image retention: images no live workspace launched from and no retained plan needs are
    // deleted from the store; build scratch that outlived its build is swept from the OS temp dir.
    // The first pass runs shortly after boot so an upgrade reclaims a full disk without waiting.
    if (env.WORKSPACE_IMAGE_GC_ENABLED) {
      const hostVm = runtimes.hostVm;
      yield* sweep(
        "image_retention",
        {
          every: env.WORKSPACE_IMAGE_GC_INTERVAL_MS,
          firstAfter: IMAGE_RETENTION_BOOT_DELAY,
        },
        Effect.gen(function* () {
          const contexts = yield* fromPromise("stale_build_contexts", () =>
            sweepStaleBuildContexts({
              olderThanMs: STALE_BUILD_CONTEXT_AGE_MS,
            }),
          );
          const images = yield* reapWorkspaceImagesEffect({
            registryClient: runtimes.registryClient,
            retainedPlans: env.WORKSPACE_IMAGE_RETAINED_PLANS,
            minAgeMs: env.WORKSPACE_IMAGE_MIN_AGE_HOURS * 60 * 60 * 1000,
            // MicroVM images are in no registry: retention deletes them with the image API.
            ...(runtimes.microvmImages === undefined
              ? {}
              : { microvmImages: runtimes.microvmImages }),
          });
          if (contexts.removed > 0 || images.deleted > 0 || images.failed > 0) {
            yield* Effect.logInfo("Workspace image retention").pipe(
              Effect.annotateLogs({
                ...images,
                staleBuildContextsRemoved: contexts.removed,
                staleBuildContextBytes: contexts.reclaimedBytes,
              }),
            );
          }
          // Host VM base disks: kept while a runner, an unremoved run or a kept data disk needs one.
          if (hostVm !== undefined) {
            const baseDisks = yield* reapHostVmBaseImagesEffect(hostVm);
            if (baseDisks.deleted > 0 || baseDisks.failed > 0) {
              yield* Effect.logInfo("Host VM base disk retention").pipe(
                Effect.annotateLogs({ ...baseDisks }),
              );
            }
          }
        }),
      );
    }

    // Run-record retention, only when the operator set SEALANT_RUN_RECORD_RETENTION_DAYS: the
    // records of runs that finished longer ago are deleted, in bounded chunks of rows.
    const days = env.SEALANT_RUN_RECORD_RETENTION_DAYS;
    if (days !== undefined) {
      yield* sweep(
        "run_record_retention",
        {
          every: RECORD_RETENTION_INTERVAL,
          firstAfter: RECORD_RETENTION_BOOT_DELAY,
        },
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const finishedBefore = new Date(now - days * 24 * 60 * 60 * 1000);
          const deleted = yield* deleteExpiredRunRecords(db, {
            finishedBefore,
          });
          if (deleted.rows > 0) {
            yield* Effect.logInfo("Run record retention").pipe(
              Effect.annotateLogs({
                ...deleted,
                retentionDays: days,
                finishedBefore,
              }),
            );
          }
        }),
      );
    }

    // Run-exec job rows hold a command's arguments. The worker deletes each when it takes it; this
    // sweep removes what a failed delete or an older worker left (finished, dead-lettered, or
    // `active` for over ten minutes).
    yield* sweep(
      "run_exec_job_rows",
      {
        every: RUN_EXEC_JOB_SWEEP_INTERVAL,
        firstAfter: RUN_EXEC_JOB_SWEEP_BOOT_DELAY,
      },
      fromEffect("run_exec_job_rows", sweepRunExecJobRows).pipe(
        Effect.tap((deleted) =>
          deleted > 0
            ? Effect.logInfo("Run-exec job sweep").pipe(Effect.annotateLogs({ deleted }))
            : Effect.void,
        ),
      ),
    );

    // Credential placements are pushed again with a backoff per placement, carried across passes.
    const placementBackoff: PlacementSweepBackoff = new Map();
    yield* sweep(
      "credential_placements",
      { every: PLACEMENT_SWEEP_INTERVAL },
      sweepCredentialPlacements({
        targetOptions,
        backoff: placementBackoff,
      }),
    );

    // Resource instances: restart what ended on its own, stop what nobody reached for its idle
    // time, converge every reach network. The first pass at start.
    const reconciler = Option.getOrUndefined(yield* WorkspaceResources);
    if (reconciler !== undefined) {
      yield* sweep(
        "resource_instances",
        { every: env.SEALANT_RESOURCE_TICK_MS },
        fromEffect("resource_instances", reconciler.tick()).pipe(
          Effect.tap((report) =>
            report.restarted.length + report.stopped.length + report.idleStopped.length > 0 ||
            report.problems.length > 0
              ? Effect.logInfo("Resource instances reconciled").pipe(
                  Effect.annotateLogs({ report }),
                )
              : Effect.void,
          ),
        ),
      );
    }

    // Paired-node resource tunnels: settle stranded prepares, revoked-while-down teardowns, and
    // offline teardowns, and converge active paired-node gateways to current resource links.
    // First pass runs at boot so a worker restart catches up immediately.
    if (pairedNodeTunnelManager !== undefined) {
      yield* sweep(
        "paired_node_tunnels",
        { every: env.SEALANT_RESOURCE_TICK_MS },
        Effect.gen(function* () {
          yield* pairedNodeTunnelManager.reconcile();
          const activeTunnels = yield* tunnelsRepo
            .listAllActive()
            .pipe(Effect.catch(() => Effect.succeed([] as const)));
          const workspaceIds = new Set(activeTunnels.map((row) => row.workspaceId));
          for (const workspaceId of workspaceIds) {
            yield* pairedNodeTunnelManager.refreshWorkspaceLinks(workspaceId);
          }
        }),
      );
    }
  }),
);

/**
 * Keep-fresh sweepers, each the only refresher of its provider's login: workspaces and inference
 * hold copies of Codex, pi, OpenCode and Antigravity logins that cannot refresh. A Claude subscription is a
 * year-long `claude setup-token`, which never rotates, so it has no sweeper. They need the
 * credential cipher; without SEALANT_CREDENTIALS_KEY there is nothing to refresh.
 */
const CredentialRefreshSweeps = Layer.effectDiscard(
  Effect.gen(function* () {
    const credentialCipher = Option.getOrUndefined(yield* WorkerCredentialCipher);
    if (credentialCipher === undefined) return;
    const env = yield* WorkerSettings;
    const { targetOptions } = yield* WorkspaceTargets;
    const options = {
      credentialCipher,
      targetOptions,
      ...(env.ANTIGRAVITY_CLI_PATH === undefined
        ? {}
        : { antigravityCliPath: env.ANTIGRAVITY_CLI_PATH }),
    };
    yield* sweep(
      "codex_session_refresh",
      {
        every: CODEX_SESSION_REFRESH_INTERVAL_MS,
        firstAfter: CODEX_SESSION_REFRESH_INTERVAL_MS,
      },
      refreshCodexSessionCredentials(options),
    );
    const hourly = {
      every: AGENT_SESSION_REFRESH_INTERVAL_MS,
      firstAfter: AGENT_SESSION_REFRESH_INTERVAL_MS,
    };
    yield* sweep("pi_session_refresh", hourly, refreshPiSessionCredentials(options));
    yield* sweep("opencode_session_refresh", hourly, refreshOpencodeSessionCredentials(options));
    yield* sweep(
      "antigravity_session_refresh",
      {
        every: ANTIGRAVITY_SESSION_REFRESH_INTERVAL_MS,
        firstAfter: ANTIGRAVITY_SESSION_REFRESH_INTERVAL_MS,
      },
      refreshAntigravitySessionCredentials(options),
    );
  }),
);

/**
 * Egress proxies (workspace isolation §7.3): every live proxy's lease is renewed with the stored
 * revocation watermark, a proxy behind storage is pushed again, and one that stops answering is
 * killed and started again with the same CA and the full stored policy. Its first pass runs at
 * boot, so a worker restart reconnects within one pass, well inside the proxies' 120 s lease.
 */
const EgressProxySweep = Layer.effectDiscard(
  Effect.gen(function* () {
    const { egressProxies } = yield* WorkspaceRuntimes;
    if (egressProxies.length === 0) return;
    const cipher = Option.getOrUndefined(yield* WorkerCredentialCipher);
    if (cipher === undefined) {
      yield* Effect.logWarning(
        "Egress proxies are configured but SEALANT_CREDENTIALS_KEY is not: proxy-backed workspaces cannot launch, and no proxy lease is renewed.",
      );
      return;
    }
    const repo = yield* WorkspaceEgressRepo;
    yield* sweep(
      "egress_proxies",
      { every: EGRESS_PROXY_HEARTBEAT_MS },
      Effect.forEach(
        egressProxies,
        (proxies) =>
          sweepEgressProxies({ repo, cipher, proxies }).pipe(
            Effect.tap((counts) =>
              counts.pushed + counts.restarted + counts.failed > 0
                ? Effect.logInfo("Egress proxy sweep").pipe(Effect.annotateLogs({ ...counts }))
                : Effect.void,
            ),
          ),
        // One orchestrator per Docker adapter, of which a worker has at most one.
        { concurrency: "unbounded", discard: true },
      ),
    );
  }),
);

/** Boat's sweeps, for a worker that runs Boat at all. */
const BoatSweeps = Layer.effectDiscard(
  Effect.gen(function* () {
    const env = yield* WorkerSettings;
    const stops = yield* WorkspaceStops;
    const pieces = Option.all({
      launching: yield* BoatLaunching,
      runs: yield* BoatRunSweeps,
      wallets: yield* BoatWalletResolver,
      keys: yield* BoatKeyChecks,
    });
    if (Option.isNone(pieces)) return;
    const { launching, runs, wallets, keys } = pieces.value;
    const accountRemovals = Option.getOrUndefined(yield* BoatAccountRemovals);
    const reaper = Option.getOrUndefined(yield* BoatImageReaper);
    // Boat's convergence calls back into the shared stop, on the root's services.
    const workerServices = yield* captureServices<WorkerServices>();

    // What this worker does for Boat, written at start (before the first consumer takes a job,
    // since this layer is built beside them) and every minute after: the API answers "can this
    // install launch Boat" from it, so a create no worker can serve is refused at create.
    const reportLaunch = fromEffect("boat_launch_report", launching.reportLaunch(env.WORKER_ID));
    yield* observedPass("boat_launch_report", reportLaunch);
    // Again once the start-time pass has pinned the install's own key, which it runs without
    // holding the start up: until then this worker reports it cannot launch in that account.
    yield* fromEffect("boat_startup", wallets.startup).pipe(
      Effect.andThen(reportLaunch),
      (self) => observedPass("boat_launch_report", self),
      Effect.forkScoped,
    );
    yield* sweep(
      "boat_launch_report",
      {
        every: BOAT_LAUNCH_REPORT_INTERVAL,
        firstAfter: BOAT_LAUNCH_REPORT_INTERVAL,
      },
      reportLaunch,
    );

    // A run held as it is stays in the sweeps' pages and is visited on every pass: each line lists
    // it when it is first held, then once an hour.
    const allocationHeldDue = boatKeptReports();
    const convergenceHeldDue = boatKeptReports();
    // The nudge: Boat's convergence sweep calls the shared stop for a Boat run that is stopping or
    // failed, as the expiry reaper calls it for every runtime. The stop decides; the sweep asks.
    const stopBoatRun: BoatSharedStop = ({ runId, stopReason }) =>
      stops
        .stop(
          { ...stops.stopBase, runId, stopReason },
          {
            budgetMs: RETAINED_LAUNCH_DRAIN_BUDGET_MS,
            label: "Boat convergence",
          },
        )
        .pipe(
          Effect.provideContext(workerServices),
          Effect.mapError((error) => runtimeCallError("the shared stop", error)),
        );
    /**
     * One pass of Boat's sweeps for one account, each sweep from where it stopped last for that
     * account: its creates, its stops and cleanups, its resource links, its build journals.
     */
    const sweepAccount = (stack: BoatWorkerStack) =>
      Effect.gen(function* () {
        const { cursors } = stack;
        const report = yield* fromEffect(
          "boat_allocations",
          stack.reconcileAllocations({
            limit: 20,
            ...(cursors.vm === undefined ? {} : { after: cursors.vm }),
          }),
        );
        cursors.vm = report.next;
        const now = yield* Clock.currentTimeMillis;
        const reconcileConvergence = stack.reconcileConvergence;
        if (reconcileConvergence !== undefined) {
          const converged = yield* fromEffect(
            "boat_convergence",
            reconcileConvergence({
              limit: 20,
              ...(cursors.convergence === undefined ? {} : { after: cursors.convergence }),
              stop: stopBoatRun,
            }),
          );
          cursors.convergence = converged.next;
          // A stop still draining or busy is at work, and a kept VM is reported by the sweep
          // itself, once an hour: only what nothing is settling is listed every pass.
          const held = boatConvergenceObligations(converged.entries, (runId) =>
            convergenceHeldDue(runId, now),
          );
          if (held.length > 0)
            yield* Effect.logWarning("Boat stop obligations remain").pipe(
              Effect.annotateLogs({ entries: held }),
            );
        }
        const reconcileResources = stack.reconcileResources;
        if (reconcileResources !== undefined) {
          const resources = yield* fromEffect(
            "boat_resources",
            reconcileResources({
              limit: 20,
              ...(cursors.resource === undefined ? {} : { after: cursors.resource }),
              live: {
                limit: BOAT_RESOURCE_PASS.livePage,
                ...(cursors.liveResource === undefined ? {} : { after: cursors.liveResource }),
              },
            }),
          );
          cursors.resource = resources.next;
          cursors.liveResource = resources.live?.next;
          // A live run both pages reached is listed once: the second reports the first's outcome.
          const paged = new Set(resources.entries.map((entry) => entry.runId));
          const held = boatResourceObligations([
            ...(resources.live?.entries ?? []).filter((entry) => !paged.has(entry.runId)),
            ...resources.entries,
          ]);
          if (held.length > 0)
            yield* Effect.logWarning("Boat resource obligations remain").pipe(
              Effect.annotateLogs({ entries: held }),
            );
        }
        const reconcileCatalog = stack.reconcileCatalog;
        if (reconcileCatalog !== undefined) yield* fromEffect("boat_catalog", reconcileCatalog());
        // A launch still being created is not an obligation, and a run held as it is is listed
        // once an hour: a failed read and a launch with more than one VM are listed every pass.
        const unresolved = boatAllocationObligations(report.entries, (runId) =>
          allocationHeldDue(runId, now),
        );
        if (unresolved.length > 0)
          yield* Effect.logWarning("Boat allocation obligations remain").pipe(
            Effect.annotateLogs({ entries: unresolved }),
          );
      }).pipe(Effect.annotateLogs({ account: stack.accountId ?? "default" }));

    /** Every Boat account that has runs, the default one first; one failing stops no other. */
    yield* sweep(
      "boat_reconcile",
      { every: BOAT_SWEEP_INTERVAL },
      Effect.gen(function* () {
        // Accounts sealant has not pinned are pinned first, and their old things looked for: until
        // pinned, such an account takes no new workspace.
        const resolved = yield* fromEffect("boat_wallets", wallets.resolveWallets());
        const pinned = resolved
          .filter((each) => each.outcome === "pinned")
          .map((each) => each.accountId);
        if (pinned.length > 0) {
          yield* Effect.logInfo("Boat accounts pinned to the wallet their things are in").pipe(
            Effect.annotateLogs({ accounts: pinned }),
          );
          yield* observedPass(
            "boat_key_reports",
            fromEffect("boat_key_reports", keys.refreshKeyReports({ force: pinned })),
          );
          if (pinned.includes("default")) yield* observedPass("boat_launch_report", reportLaunch);
        }
        const stacks = yield* fromEffect("boat_stacks", runs.sweptStacks());
        for (const stack of stacks) yield* observedPass("boat_account", sweepAccount(stack));
        // What an interrupted full check of a Boat key left in Boat is deleted here, once its claim
        // has passed.
        const proofs = yield* fromEffect("boat_key_proofs", keys.sweepKeyProofs());
        const pending = proofs.filter((each) => each.outcome === "pending");
        if (pending.length > 0)
          yield* Effect.logWarning(
            "Boat full checks still hold something in Boat; the next pass tries again",
          ).pipe(
            Effect.annotateLogs({
              proofs: pending.map((each) => each.proofId),
            }),
          );
        // Saved images an account made in a wallet it no longer names: removed there.
        const removeImagesElsewhere = wallets.removeImagesElsewhere;
        if (removeImagesElsewhere !== undefined) {
          const elsewhere = yield* fromEffect("boat_images_elsewhere", removeImagesElsewhere());
          for (const each of elsewhere)
            if (each.removed > 0)
              yield* Effect.logInfo(
                "Boat images removed from a wallet their account no longer names",
              ).pipe(Effect.annotateLogs({ ...each }));
        }
        const reconcileRemovals = accountRemovals?.reconcileRemovals;
        if (reconcileRemovals !== undefined) {
          const removals = yield* fromEffect("boat_removals", reconcileRemovals());
          for (const removal of removals)
            if (removal.outcome === "removed")
              yield* Effect.logInfo("Boat account removed; its saved images are deleted").pipe(
                Effect.annotateLogs({ account: removal.accountId }),
              );
        }
      }),
    );

    // A restart dropped every tunnel carrier this worker held. The sweep above reopens a run's only
    // when it configures it: twenty live runs a pass, each after a full configuration. Reopen every
    // live run's carrier now, beside the sweep: a carrier the sweep opens first is left as it is.
    const reopenCarriers = runs.reopenCarriers;
    if (reopenCarriers !== undefined) {
      yield* fromEffect("boat_carriers", reopenCarriers()).pipe(
        Effect.tap(({ runIds }) =>
          runIds.length > 0
            ? Effect.logInfo("Boat tunnel carriers reopened").pipe(
                Effect.annotateLogs({ runs: runIds.length }),
              )
            : Effect.void,
        ),
        (self) => observedPass("boat_carriers", self),
        Effect.forkScoped,
      );
    }
    // A session whose sealed bearer no longer opens cannot be drained: said at start, by run. It
    // reads the database only and never stops the worker.
    const verifyBearers = runs.verifyBearers;
    if (verifyBearers !== undefined) {
      yield* fromEffect("boat_bearers", verifyBearers()).pipe(
        Effect.tap(({ checked, unopened }) =>
          unopened.length > 0
            ? Effect.logError(
                "Boat sealed bearers do not open; their sessions cannot be drained",
              ).pipe(Effect.annotateLogs({ runs: unopened, checked }))
            : checked > 0
              ? Effect.logInfo("Boat sealed bearers open").pipe(
                  Effect.annotateLogs({ runs: checked }),
                )
              : Effect.void,
        ),
        (self) => observedPass("boat_bearers", self),
        Effect.forkScoped,
      );
    }

    // Every Boat key's report kept fresh: the install's own key checked now, at start, and every
    // key whose report is a day old checked again (looked at hourly). Read-only calls to Boat.
    const refreshKeys = (force: readonly string[]) =>
      fromEffect("boat_key_reports", keys.refreshKeyReports({ force })).pipe(
        Effect.tap((outcomes) => {
          const unanswered = outcomes.filter(
            (each) => each.outcome !== "refreshed" && each.outcome !== "fresh",
          );
          return unanswered.length > 0
            ? Effect.logWarning("Boat key reports not refreshed; the last ones are kept").pipe(
                Effect.annotateLogs({ accounts: unanswered }),
              )
            : Effect.void;
        }),
      );
    yield* observedPass("boat_key_reports", refreshKeys(["default"])).pipe(
      Effect.andThen(
        observedPass("boat_key_reports", refreshKeys([])).pipe(
          Effect.repeat({
            schedule: Schedule.spaced(BOAT_KEY_REFRESH_INTERVAL),
          }),
          Effect.delay(BOAT_KEY_REFRESH_INTERVAL),
        ),
      ),
      Effect.forkScoped,
    );

    // Boat image retention: each Boat account's saved images that no workspace can use any more
    // are removed (`reapImages`), hourly by default, the first pass a minute after start.
    const reapImages = reaper?.reapImages;
    if (reapImages !== undefined && env.SEALANT_BOAT_IMAGE_GC_ENABLED) {
      yield* sweep(
        "boat_image_retention",
        {
          every: env.SEALANT_BOAT_IMAGE_GC_INTERVAL_MS,
          firstAfter: BOAT_IMAGE_RETENTION_BOOT_DELAY,
        },
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const accounts = yield* fromEffect(
            "boat_image_retention",
            reapImages({
              stoppedSince: new Date(now - env.SEALANT_BOAT_IMAGE_RESUME_DAYS * 86_400_000),
              unusedSince: new Date(now - env.SEALANT_BOAT_IMAGE_MIN_AGE_HOURS * 3_600_000),
            }),
          );
          for (const account of accounts) {
            if (account.removed > 0)
              yield* Effect.logInfo("Boat images no workspace can use were removed").pipe(
                Effect.annotateLogs({
                  account: account.accountId,
                  removed: account.removed,
                  kept: account.kept,
                }),
              );
            if (account.obligations.length > 0)
              yield* Effect.logWarning(
                "Boat image removals remain; the next pass tries again",
              ).pipe(
                Effect.annotateLogs({
                  account: account.accountId,
                  entries: account.obligations,
                }),
              );
          }
        }),
      );
    }
  }),
);

/**
 * Every sweep, each group in its own layer: on shutdown they are interrupted together (beside the
 * consumers' drain), before the assembly they run on is released.
 */
export const SweepsLayer: Layer.Layer<never, never, SweepRequirements> = Layer.mergeAll(
  RuntimeSweeps,
  RecoverySweep,
  RetentionSweeps,
  CredentialRefreshSweeps,
  EgressProxySweep,
  BoatSweeps,
);
