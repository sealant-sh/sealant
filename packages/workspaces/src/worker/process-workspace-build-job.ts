import { randomUUID } from "node:crypto";

import {
  CAPTURE_TOKEN_SECRET_ENV_NAME,
  formatWorkspaceEnvIssue,
  parseWorkspaceSecretEnv,
  splitPlatformSecretEnv,
} from "@sealant/api-contracts/workspace-environment";
import type { CredentialCipherService, CredentialInjection } from "@sealant/credentials";
import {
  ResourceDomainRepo,
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceCaptureDrainRepo,
  CredentialPlacementRepo,
  recordLaunchHome,
  WorkspaceCredentialHomeRepo,
  WorkspaceEgressRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  DatabaseTransaction,
  LAUNCH_OWNERSHIP_LOST_MESSAGE,
  WorkspaceRuntimeInstanceRepoInvariantError,
  type WorkspaceLaunchCredentialInjection,
  type WorkspaceRuntimeInstance,
  type WorkspaceRuntimeInstanceStopReason,
  workspaceCredentialHomeProviderValues,
  WorkspaceBuildJobStateRepo,
  WorkspaceRuntimeLaunchRepo,
} from "@sealant/db";
import { currentTraceCarrier, logFailure } from "@sealant/observability";
import { type GitHubSourceIntegration } from "@sealant/source-integrations";
import {
  nativeArtifactConsumerSchema,
  parseLegacyWorkspacePublication,
  type WorkspacePublication,
  type NativePublicationKey,
  newWorkspaceSchema,
  workspaceImageProbeSchema,
  type NewWorkspace,
  type WorkspaceBuild,
  type WorkspaceCredentialsHome,
  type WorkspaceImageProbe,
} from "@sealant/validators";
import { Cause, Clock, Deferred, Effect, Exit, Option, Result, Schedule, Schema } from "effect";

import { nativeWorkspaceInstallation } from "../buildkit/buildkit-builder.js";
import {
  describeImageBuildStep,
  type ImageBuildProgress,
  type PlannedWorkspaceImageBuild,
} from "../buildkit/index.js";
import { imageAppliesOwnerMap } from "../buildkit/person-layout.js";
import { NativeCatalogError } from "../images/boat/catalog/service.js";
import {
  parsePublishedReference,
  planImageCoordinates,
  type WorkspaceImageBuilder,
} from "../images/index.js";
import { RegistryNameError, type RegistryClient } from "../registry/index.js";
import {
  LaunchHookError,
  LaunchRetainedError,
  launchHoldsCaptures,
  sealantdHasRecoveryBoot,
  sealantdImageOfContainerfile,
  selectRuntimeAdapter,
  homeCredentialProviderOf,
  HOME_CREDENTIAL_FILES,
  homeScriptStdin,
  launchHomeGeneration,
  newHomeGeneration,
  type CredentialFileInjection,
  type HomeFileCredentialProvider,
  type PublishedImage,
  type RegisteredRuntime,
  type RuntimeAdapter,
  type RuntimeAdapterId,
  type RuntimeAdapterLaunchHooks,
  type RuntimeLaunchIdentity,
} from "../runtime/index.js";
import {
  hostDirectoryLaunchMaterialStager,
  type LaunchMaterialStager,
} from "../runtime/launch-material.js";
import type { RuntimeLaunch } from "../runtime/runtime-adapter.js";
import { runtimeCall } from "../runtime/runtime-call.js";
import { resolveCredentialInjections } from "./connected-account-resolver.js";
import {
  egressProxyLaunch,
  needsEgressProxy,
  withBrokeredPlaceholders,
  withPinnedEgressPolicy,
} from "./egress-proxy-launch.js";
import {
  fallingBackTo,
  WorkspaceBuildJobProcessingError,
  swallowingFailure as sharedSwallowingFailure,
  toWorkspaceBuildJobProcessingError,
  workspaceBuildJobProcessingError,
} from "./errors.js";
import {
  resolveDotfilesRuntimeEnv,
  resolveWorkspaceCloneAuth,
} from "./github-installation-auth-resolver.js";
import { DEFAULT_CAPTURE_DEADLINE_SETTINGS } from "./preserve-before-deadline.js";

export { WorkspaceBuildJobProcessingError } from "./errors.js";

/** The services the job pipeline resolves from context. */
export type ProcessWorkspaceBuildJobRequirements = Effect.Services<
  ReturnType<typeof processWorkspaceBuildJobEffect>
>;

/** Options for one build job's pipeline; its repositories come from context. */
export interface ProcessWorkspaceBuildJobEffectOptions {
  readonly jobId: string;
  readonly workerId: string;
  readonly leaseDurationMs: number;
  /**
   * How long a launch owns its `pending` row without renewal (the launch renews it every third
   * of this while it waits for readiness). A worker lost mid-launch leaves a launch the
   * stranded-launch sweep adopts this long after the last renewal — the executor is then
   * retained, drained and preserved like any other, instead of sitting unowned for the build
   * job's lease. Default `DEFAULT_LAUNCH_LEASE_MS` (2 minutes).
   */
  readonly launchLeaseMs?: number;
  /**
   * How long before a runtime's own deadline (a MicroVM's maximum duration) its preservation
   * starts (`WORKSPACE_CAPTURE_DEADLINE_LEAD_MS`, the deadline sweep's lead). A launch still
   * waiting for readiness when that moment comes stops waiting: its executor is kept as a
   * retained launch, which the deadline sweep drains at once. Absent: the default lead.
   */
  readonly preservationLeadMs?: number;
  /**
   * Every runtime this worker can launch on, each with the builder of the image it boots. The
   * selected runtime's builder builds the blueprint's image; there is no worker-wide builder.
   */
  readonly runtimes: readonly RegisteredRuntime[];
  readonly defaultRuntimeAdapterId: RuntimeAdapterId;
  readonly registryClient: RegistryClient;
  readonly gitHubSourceIntegration?: GitHubSourceIntegration;
  /**
   * Decrypts connected-account credentials at launch (design doc §6). Undefined when
   * SEALANT_CREDENTIALS_KEY is not configured — launching a blueprint that carries
   * credentialRefs then fails with a typed misconfiguration error.
   */
  readonly credentialCipher?: CredentialCipherService;
  /**
   * Stages boot material (dotfiles archives, secret env) for the selected runtime. Defaults to
   * host directories the Docker adapter bind-mounts; Kubernetes deployments inject their own.
   */
  readonly launchMaterialStager?: LaunchMaterialStager;
  /**
   * Images the operator declares to have sealantd's recovery boot
   * (`SEALANT_SEALANTD_RECOVERY_BOOT_IMAGES`, `declaredRecoveryBootImages`). None when unset.
   */
  readonly recoveryBootImages?: readonly string[];
  /**
   * How a failed write of a capture launch's recovery credential is retried before the launch
   * is refused. Default `DEFAULT_RECOVERY_CREDENTIAL_RETRY`.
   */
  readonly recoveryCredentialRetry?: RecoveryCredentialRetry;
  /**
   * How often a build's progress is written to its job row while it changes; the claim's lease is
   * renewed with it, and at least every third of the lease. Default
   * `DEFAULT_BUILD_PROGRESS_INTERVAL_MS` (5 s).
   */
  readonly buildProgressIntervalMs?: number;
  /**
   * How long an image build may run in total, however much it prints
   * (`WORKSPACE_IMAGE_BUILD_MAX_MS`). Past it the build is stopped and the job fails with
   * `image-build-timeout`, so a build that never ends cannot hold a worker and its lease forever.
   * Default `DEFAULT_IMAGE_BUILD_MAX_MS` (45 minutes).
   */
  readonly imageBuildMaxMs?: number;
  /**
   * Told when a launch failed after its executor started and the executor was kept (the run is
   * recorded `failed` with `LAUNCH_RETAINED_ERROR_CODE`), with the runtime that holds it. The
   * retained-launch sweep drains and stops such an executor on its next tick; a worker that
   * should not wait for the tick starts that same stop from here. Called once the record is
   * written, never awaited: what it starts is its own, and its failure is not the launch's.
   * Absent: the sweep's next tick, as always.
   */
  readonly onLaunchRetained?: (runId: string, adapter: RuntimeAdapterId) => void;
  /**
   * Told, once, when a write of the launch's executor finds a stop requested of the run: a stop
   * arrived while the launch had recorded no executor, and left the executor to the launch
   * (`process-workspace-stop.ts`). What it is told starts that stop at once. Called once the
   * executor is on the row, never awaited: what it starts is its own. Absent: the reaper finds the
   * recorded executor (stranded, superseded or expired) on its next tick.
   */
  readonly onLaunchStopRequested?: (stop: LaunchStopRequest) => void;
}

/** A stop requested of a run while it launched (`onLaunchStopRequested`). */
export interface LaunchStopRequest {
  readonly runId: string;
  readonly adapter: RuntimeAdapterId;
  readonly stopReason: WorkspaceRuntimeInstanceStopReason;
  /** The run's workspace, when the launch read it: the stop settles its row. */
  readonly workspaceId?: string;
}

/** How often a build in progress records what it is doing, when the worker names nothing else. */
export const DEFAULT_BUILD_PROGRESS_INTERVAL_MS = 5_000;

/** How long an image build may run, whatever it prints, when the worker names nothing else. */
export const DEFAULT_IMAGE_BUILD_MAX_MS = 45 * 60_000;

/** The code a build job fails with when its image build ran past `imageBuildMaxMs`. */
export const IMAGE_BUILD_TIMEOUT_CODE = "image-build-timeout";

/** How long a launch owns its row without renewal when the worker names nothing else. */
export const DEFAULT_LAUNCH_LEASE_MS = 2 * 60_000;

/** How a failed write of a capture launch's recovery credential is retried before launch. */
export interface RecoveryCredentialRetry {
  /** Further attempts after the first. */
  readonly times: number;
  /** The pause between attempts. */
  readonly spacingMs: number;
}

export const DEFAULT_RECOVERY_CREDENTIAL_RETRY: RecoveryCredentialRetry = {
  times: 5,
  spacingMs: 1_000,
};

/** A capture launch refused because its recovery credential could not be kept. */
const recoveryCredentialNotKept = (why: string) =>
  toWorkspaceBuildJobProcessingError(
    new Error(
      `The capture workspace was not launched: its recovery credential could not be kept (${why}). A capture executor starts only once the credential that can recover it is stored; nothing ran.`,
    ),
  );

/**
 * Store a capture launch's recovery credential — its capture token, sealed — beside its drain
 * record, or fail: a capture executor is admitted only once the credential that can recover it
 * is durable (review 5 #4). Fails when there is no run, no token, no cipher or no drain
 * repository to keep it with, or when the write still fails after the retries.
 */
const keepRecoveryCredential = (input: {
  readonly runId: string | null;
  readonly captureToken: string | undefined;
  readonly cipher: CredentialCipherService | undefined;
  readonly retry: RecoveryCredentialRetry;
}) =>
  Effect.gen(function* () {
    const drains = yield* Effect.serviceOption(WorkspaceCaptureDrainRepo);
    if (input.runId === null) {
      return yield* recoveryCredentialNotKept("the launch names no run");
    }
    if (input.captureToken === undefined) {
      return yield* recoveryCredentialNotKept("the launch carries no capture token");
    }
    if (input.cipher === undefined) {
      return yield* recoveryCredentialNotKept("no credentials key is configured to seal it");
    }
    if (Option.isNone(drains)) {
      return yield* recoveryCredentialNotKept("this worker has no drain record to keep it with");
    }
    const runId = input.runId;
    const captureToken = input.captureToken;
    const cipher = input.cipher;
    yield* cipher.encrypt(JSON.stringify({ [CAPTURE_TOKEN_SECRET_ENV_NAME]: captureToken })).pipe(
      Effect.flatMap((sealed) => drains.value.storeCaptureToken({ runId, sealed: sealed.sealed })),
      Effect.tapError((cause) =>
        Effect.logWarning(
          `Launch of run ${runId}: keeping its sealed capture token for recovery failed; retrying before the launch.`,
          cause,
        ),
      ),
      Effect.retry({
        times: Math.max(0, input.retry.times),
        schedule: Schedule.spaced(Math.max(0, input.retry.spacingMs)),
      }),
      Effect.mapError((cause) =>
        recoveryCredentialNotKept(
          `storing it failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
      ),
    );
  });

type LaunchFields = Omit<RuntimeLaunch<WorkspacePublication>, "publication">;
interface PreparedPublication {
  readonly adapterId: RuntimeAdapterId;
  readonly publication: WorkspacePublication;
  readonly launch: (
    input: LaunchFields,
    hooks?: RuntimeAdapterLaunchHooks,
  ) => ReturnType<RuntimeAdapter["launch"]>;
}
const preparedPublication = <P extends WorkspacePublication>(
  adapter: RuntimeAdapter<P>,
  publication: P,
): PreparedPublication => ({
  adapterId: adapter.id,
  publication,
  launch: (input, hooks) => adapter.launch({ ...input, publication }, hooks),
});

// Staging of launch material (dotfiles archives, secret env) lives in
// `../runtime/launch-material.ts`; these re-exports keep the historical import paths working.
export { dotfilesStagingRoot, removeStagedSecretEnv } from "../runtime/launch-material.js";

/**
 * Unseal the job's `secretEnv` (the transient secret channel) and re-validate it with the public
 * policy — the same check the API ran at create, applied again at the last hop before it becomes
 * a boot file. Never logs or embeds a value; failures name the rule.
 */
const unsealSecretEnv = (
  sealed: string,
  credentialCipher: CredentialCipherService | undefined,
): Effect.Effect<Readonly<Record<string, string>>, WorkspaceBuildJobProcessingError> =>
  Effect.gen(function* () {
    if (credentialCipher === undefined) {
      return yield* toWorkspaceBuildJobProcessingError(
        new Error(
          "This launch carries a sealed secretEnv but the worker has no credential cipher configured (SEALANT_CREDENTIALS_KEY).",
        ),
      );
    }
    const plaintext = yield* credentialCipher
      .decrypt(sealed)
      .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
    const parsedJson = yield* Effect.try({
      try: (): unknown => JSON.parse(plaintext),
      catch: () => toWorkspaceBuildJobProcessingError(new Error("Sealed secretEnv is not JSON.")),
    });
    const record = Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.String))(
      parsedJson,
    );
    if (Result.isFailure(record)) {
      return yield* toWorkspaceBuildJobProcessingError(
        new Error("Sealed secretEnv is not a string map."),
      );
    }
    // The control plane seals its own platform-owned entries (the capture token) beside the
    // caller's map; the caller policy re-applies to the caller's lane only.
    const { callerEnv, platformEnv } = splitPlatformSecretEnv(record.success);
    const policy = parseWorkspaceSecretEnv(callerEnv);
    if (!policy.ok) {
      return yield* toWorkspaceBuildJobProcessingError(
        new Error(
          `Sealed secretEnv failed policy at launch: ${policy.issues.map(formatWorkspaceEnvIssue).join("; ")}`,
        ),
      );
    }
    return { ...policy.env, ...platformEnv };
  });

/** Split the resolver's injection plan into the adapter-launch env record + file list. */
const splitCredentialInjections = (
  injections: readonly CredentialInjection[],
  credentialsHome:
    | { readonly home: WorkspaceCredentialsHome; readonly generation: string }
    | undefined,
): {
  readonly credentialEnv: Record<string, string>;
  readonly credentialFiles: readonly CredentialFileInjection[];
} => {
  const credentialEnv: Record<string, string> = {};
  const credentialFiles: CredentialFileInjection[] = [];
  const homeFiles: Array<{
    readonly provider: HomeFileCredentialProvider;
    readonly content: string;
  }> = [];

  for (const injection of injections) {
    if (injection.kind === "env") {
      credentialEnv[injection.key] = injection.value;
      continue;
    }
    if (credentialsHome === undefined) {
      credentialFiles.push({
        path: injection.path,
        contentBase64: injection.contentBase64,
        mode: injection.mode,
      });
      continue;
    }
    const prefix = `${credentialsHome.home.path}/`;
    const provider = injection.path.startsWith(prefix)
      ? homeCredentialProviderOf(injection.path.slice(prefix.length))
      : undefined;
    if (provider === undefined) {
      throw new Error(
        `Credential file '${injection.path}' is not one of the login files of home '${credentialsHome.home.path}'.`,
      );
    }
    homeFiles.push({
      provider,
      content: Buffer.from(injection.contentBase64, "base64").toString("utf8"),
    });
  }

  // A credentialsHome's logins are one write, one exec, whatever their number (§6d).
  if (credentialsHome !== undefined && homeFiles.length > 0) {
    credentialFiles.push({
      path: credentialsHome.home.path,
      contentBase64: homeScriptStdin(homeFiles.map(({ content }) => content)),
      mode: "600",
      home: {
        uid: credentialsHome.home.uid,
        gid: credentialsHome.home.gid,
        generation: credentialsHome.generation,
        providers: homeFiles.map(({ provider }) => provider),
      },
    });
  }

  return { credentialEnv, credentialFiles };
};

const recordLaunchLoginsOrWarn = (input: {
  readonly runId: string;
  readonly home: string;
  readonly generation: string;
  readonly ownerUserId: string | undefined;
  readonly injections: readonly WorkspaceLaunchCredentialInjection[];
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const homes = yield* Effect.serviceOption(WorkspaceCredentialHomeRepo);
    const placements = yield* Effect.serviceOption(CredentialPlacementRepo);
    if (Option.isNone(homes) || Option.isNone(placements) || input.ownerUserId === undefined) {
      return yield* Effect.logWarning(
        `Launch ${input.runId}: the logins written into ${input.home} are not recorded (${Option.isNone(homes) || Option.isNone(placements) ? "no home repository" : "no owner"}); refreshes do not reach them until they are put again.`,
      );
    }
    const onBehalfOfUserId = input.ownerUserId;
    const key = { runId: input.runId, home: input.home };
    const logins = input.injections.flatMap((entry) => {
      if (entry.injection !== "file" || entry.home === undefined) return [];
      const provider = workspaceCredentialHomeProviderValues.find(
        (candidate) => candidate === entry.provider,
      );
      return provider === undefined
        ? []
        : [
            {
              provider,
              accountId: entry.connectedAccountId,
              path: `${input.home}/${HOME_CREDENTIAL_FILES[provider]}`,
              ...entry.placed,
            },
          ];
    });
    // Only into a home nobody holds: never over a record someone else made. Retried briefly: a
    // home left unrecorded would get no refreshes until it is put again.
    yield* homes.value
      .withLockedHome(key, (held) =>
        held === undefined
          ? placements.value
              .transact(
                key,
                logins.map((login) => login.accountId),
                (state) => ({
                  result: undefined,
                  placements: recordLaunchHome(state, {
                    key,
                    logins,
                    newId: () => `cpl_${randomUUID()}`,
                  }),
                  insertHome: {
                    onBehalfOfUserId,
                    generation: input.generation,
                    releasing: false,
                  },
                }),
              )
              .pipe(
                Effect.as({
                  result: undefined,
                  outcome: { kind: "keep" as const },
                }),
              )
          : Effect.succeed({
              result: undefined,
              outcome: { kind: "keep" as const },
            }),
      )
      .pipe(Effect.retry({ times: 3, schedule: Schedule.spaced("200 millis") }));
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(
        `Launch ${input.runId}: recording the logins in ${input.home} failed; refreshes do not reach them until they are put again.`,
        Cause.fail(error),
      ),
    ),
  );

/** A per-person launch refused because its image's daemon may not apply the owner map. */
export class OwnerMapRefusedError extends Schema.TaggedError<OwnerMapRefusedError>()(
  "OwnerMapRefusedError",
  {
    message: Schema.String,
    code: Schema.Literals(["owner-map-unsupported", "owner-map-unverified"]),
  },
) {}

/**
 * Why a launch whose capture source names an owner map cannot run on this image, or `undefined`
 * when it can (or names none). Only an image whose probe reports `restore.owner_map` from its
 * sealantd takes one: not known is refused too, never launched on the hope.
 */
export const ownerMapLaunchRefusal = (
  spec: NewWorkspace,
  probe: WorkspaceImageProbe | undefined,
): OwnerMapRefusedError | undefined => {
  const source = spec.sources.workspace;
  if (source.kind !== "capture" || source.ownerMap === undefined) return undefined;
  const applies = imageAppliesOwnerMap(probe);
  if (applies === "yes") return undefined;
  const why =
    probe === undefined
      ? "its image records no probe, so sealant cannot tell whether its sealantd applies one"
      : applies === "unknown"
        ? "its image's sealantd answered the probe with something sealant cannot read"
        : "its image's sealantd does not report restore.owner_map";
  return new OwnerMapRefusedError({
    message: `The workspace was not launched: its capture source names an owner map, and ${why}. A daemon without it would restore every file as root's and keep no-new-privileges, so nobody could edit them or use sudo. Nothing ran; launch it on an image whose personLayout reports the sealantd capabilities, or without an owner map.`,
    code: applies === "no" ? "owner-map-unsupported" : "owner-map-unverified",
  });
};

const swallowingFailure = (operation: string) =>
  sharedSwallowingFailure("Workspace build job", operation);

/**
 * What a failure cleanup records for `cause`: its typed failure, or for a defect the error
 * `defect` builds. The defect's own message is not recorded where the user reads it; the defect
 * still propagates and is reported there. Undefined for an interruption alone.
 */
const failureOfCause = (
  cause: Cause.Cause<WorkspaceBuildJobProcessingError>,
  defect: () => Error,
): WorkspaceBuildJobProcessingError | undefined => {
  if (Cause.hasInterruptsOnly(cause)) return undefined;
  const typed = Cause.findErrorOption(cause);
  return Option.isSome(typed) ? typed.value : toWorkspaceBuildJobProcessingError(defect());
};

interface PlanHashReuse {
  readonly publishedImage: PublishedImage;
  readonly builderId: string;
  readonly resultPayload: WorkspaceBuild;
  readonly planHash: string;
}

/**
 * The plan-hash short-circuit: when the Docker-free plan of this job hashes identically to the
 * plan recorded by the latest succeeded publish in the same registry, AND that publish's tag still
 * resolves to its recorded digest, the BuildKit walk + publish can be skipped entirely — the
 * already-published image is byte-equivalent to what this build would produce.
 *
 * The lookup is keyed by plan hash, not repository:tag: the SDK stamps every create with its own
 * name, so consecutive sessions over an unchanged plan share nothing BUT the hash. The reused
 * image keeps living where the prior job published it; this job records those content references.
 *
 * Strictly best-effort: any failure (repo lookup, registry HEAD) resolves to `null` and the job
 * falls through to a full build, which surfaces the real error if one exists.
 */
const attemptPlanHashReuse = (input: {
  readonly job: {
    readonly registryId: string;
  };
  readonly spec: NewWorkspace;
  readonly planned: PlannedWorkspaceImageBuild;
  readonly registryClient: RegistryClient;
  readonly readProbe: WorkspaceImageBuilder["readProbe"];
}): Effect.Effect<PlanHashReuse | null, never, WorkspaceBuildJobRepo> =>
  Effect.gen(function* () {
    const jobs = yield* WorkspaceBuildJobRepo;
    const planned = input.planned;

    const priorJob = yield* jobs.getLatestSucceededJobByPlanHash({
      registryId: input.job.registryId,
      planHash: planned.planHash,
    });

    if (
      priorJob === undefined ||
      priorJob.publishedReference === null ||
      priorJob.publishedDigestReference === null ||
      priorJob.publishedDigest === null
    ) {
      return null;
    }

    // The prior publish's tag must still point at the digest we recorded — a registry GC or an
    // out-of-band push makes the stored publish unusable and forces a fresh build. The tag is the
    // one actually pushed (plan-keyed since plan coordinates; the job's own name before that).
    const prior = parsePublishedReference(priorJob.publishedReference) ?? {
      repository: priorJob.repository,
      tag: priorJob.tag,
    };
    // A prior publish may carry a name from before names were held to the OCI grammar. That is
    // "no image to reuse", and the job rebuilds under a name the client accepts.
    const registryDigest = yield* runtimeCall("reading the prior image's manifest", () =>
      input.registryClient.headManifest(prior.repository, prior.tag).catch((error: unknown) => {
        if (error instanceof RegistryNameError) return null;
        throw error;
      }),
    );

    if (registryDigest !== priorJob.publishedDigest) {
      return null;
    }

    const publishedImage: PublishedImage = {
      repository: prior.repository,
      tag: prior.tag,
      reference: priorJob.publishedReference,
      digestReference: priorJob.publishedDigestReference,
      digest: priorJob.publishedDigest,
    };

    const artifactName =
      priorJob.resultPayload?.metadata?.defaultArtifactName ??
      `sealant-workspace-${planned.osFamily}`;
    // The image is the one the prior build probed, so its answer is this build's too: without it a
    // client would see "unknown" for every create but the first of a plan.
    const priorProbe = Schema.decodeUnknownResult(workspaceImageProbeSchema)(
      priorJob.resultPayload?.metadata?.imageProbe,
    );
    // A per-person launch is refused without a probe: read it from the image, else build again.
    const source = input.spec.sources.workspace;
    const readProbe = input.readProbe;
    const ownerMapWithoutProbe =
      Result.isFailure(priorProbe) && source.kind === "capture" && source.ownerMap !== undefined;
    if (ownerMapWithoutProbe && readProbe === undefined) return null;
    const readback =
      ownerMapWithoutProbe && readProbe !== undefined
        ? yield* Effect.promise(() =>
            readProbe({ planned, image: publishedImage }).catch((error: unknown) => ({
              kind: "unread" as const,
              note: `The image probe could not be read back from ${publishedImage.digestReference}: ${error instanceof Error ? error.message : String(error)}`,
            })),
          )
        : undefined;
    const imageProbe = Result.isSuccess(priorProbe)
      ? priorProbe.success
      : readback?.kind === "read"
        ? readback.probe
        : undefined;

    return {
      publishedImage,
      builderId: planned.osFamily,
      planHash: planned.planHash,
      resultPayload: {
        builder: {
          id: planned.osFamily,
          osFamily: planned.osFamily,
        },
        artifacts: [
          {
            kind: "oci-image" as const,
            name: artifactName,
            reference: priorJob.publishedReference,
            loader: "registry" as const,
          },
        ],
        metadata: {
          defaultArtifactName: artifactName,
          notes: [
            `Reused published image ${priorJob.publishedDigestReference}: plan hash ${planned.planHash} unchanged; build and publish skipped.`,
            ...(readback?.kind === "unread" ? [readback.note] : []),
          ],
          planHash: planned.planHash,
          ...(imageProbe === undefined ? {} : { imageProbe }),
        },
      },
    };
  }).pipe(
    Effect.catch((error) =>
      Effect.logDebug(
        "Workspace build job plan-hash reuse check failed; falling through to a full build.",
        Cause.fail(error),
      ).pipe(Effect.as(null)),
    ),
  );

/**
 * Process a single workspace build job as one Effect program.
 *
 * Repositories are resolved from context; external collaborators (compiler, registry, runtime
 * adapters, GitHub integration) are wrapped at the boundary with `Effect.tryPromise`. The flow
 * is split into two phases around the point the job is marked succeeded so cleanup knows whether
 * the build itself failed:
 *
 *  - Phase A (build + publish + mark-succeeded): on failure the job is marked failed.
 *  - Phase B (launch + record runtime instance): on failure the build stays succeeded.
 *
 * Both phases share best-effort cleanup (record a failed runtime instance, mark the attempt
 * failed) that never masks the originating error.
 */
export const processWorkspaceBuildJobEffect = Effect.fn("sealant.workspace.build")(function* (
  options: ProcessWorkspaceBuildJobEffectOptions,
) {
  const jobs = yield* WorkspaceBuildJobRepo;
  const jobStates = yield* WorkspaceBuildJobStateRepo;
  const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
  const launches = yield* WorkspaceRuntimeLaunchRepo;
  const attempts = yield* WorkspaceAttemptRepo;

  const job = yield* jobStates
    .claimJobById({
      id: options.jobId,
      workerId: options.workerId,
      leaseDurationMs: options.leaseDurationMs,
    })
    .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));

  if (job === null) {
    return null;
  }

  yield* Effect.annotateCurrentSpan({
    "sealant.job_id": job.id,
    ...(job.runId === null ? {} : { "sealant.run_id": job.runId }),
  });

  // This worker's claim on the job. A build can outlive its claim lease, and another worker then
  // claims the job and builds it again; success AND failure are committed only under this exact
  // claim, so the run is launched by exactly one of them (review 5 #1: a second launch of a
  // capture run adopts the first one's executor) and a loser never reports its successor's run
  // failed (review 6 #8).
  const claim = { workerId: options.workerId, attemptCount: job.attemptCount };

  // The launch ownership this worker holds on the run's runtime row, once its `pending` row is
  // written (Phase B). `lost`: the stranded-launch sweep adopted the launch, or the deadline sweep
  // preempted it — the row is theirs, and this worker writes nothing over it and leaves the
  // launch material to whoever stops the executor.
  const launchOwnership: { owner: string | undefined; lost: boolean } = {
    owner: undefined,
    lost: false,
  };

  // The failed runtime row a failure leaves: a capture-sourced launch that failed after its
  // executor started keeps the executor's identity (and `LAUNCH_RETAINED_ERROR_CODE`) so the
  // retained-launch sweep drains it before it is stopped; `finishedAt` stays unset — the
  // executor is still running. Once this worker wrote the launch's `pending` row, the write is
  // fenced on its launch ownership.
  const failedRuntimeRow = (runId: string, error: WorkspaceBuildJobProcessingError) => {
    const retained = error.cause instanceof LaunchRetainedError ? error.cause.identity : undefined;
    return runtimeInstances.upsertRuntimeInstance({
      runId,
      status: "failed",
      releaseLaunch: true,
      ...(launchOwnership.owner === undefined ? {} : { fenceLaunchOwner: launchOwnership.owner }),
      ...(error.errorCode === undefined ? {} : { errorCode: error.errorCode }),
      errorMessage: error.message,
      ...(retained === undefined
        ? { finishedAt: new Date() }
        : {
            adapter: retained.adapter,
            resourceId: retained.resourceId,
            reference: retained.reference,
            ...(retained.endpoint === undefined ? {} : { endpoint: retained.endpoint }),
            ...(retained.controlScope === undefined ? {} : { controlScope: retained.controlScope }),
            ...(retained.deadline === undefined
              ? {}
              : { runtimeDeadlineAt: new Date(retained.deadline) }),
          }),
    });
  };

  // Phase A failed: the build (or its publish) failed under this worker's claim. The job is
  // marked failed only while this claim still holds it, and the run's attempt and runtime rows
  // are written only when it did — atomically with it where the worker has a transaction. A
  // claimant whose lease expired and was taken over writes nothing: the job, its attempt and
  // its runtime belong to the claim that holds it now (review 6 #8). Never masks the error.
  const buildFailureCleanup = (jobError: WorkspaceBuildJobProcessingError) =>
    Effect.gen(function* () {
      const writes = Effect.gen(function* () {
        const failed = yield* jobStates.markJobFailed({
          id: job.id,
          claim,
          errorMessage: jobError.message,
          ...(jobError.errorCode === undefined ? {} : { errorCode: jobError.errorCode }),
        });
        if (failed === null) {
          return false;
        }
        if (job.runId !== null) {
          yield* failedRuntimeRow(job.runId, jobError);
          yield* attempts.markAttemptFailed({ id: job.runId });
        }
        return true;
      });
      const transaction = yield* Effect.serviceOption(DatabaseTransaction);
      const owned = yield* (
        Option.isSome(transaction) ? transaction.value.run(writes) : writes
      ).pipe(
        Effect.catch((failure) =>
          Effect.logWarning(
            `Workspace build job ${job.id}: recording its failure failed; the job stays with its claim, whose lease lapses and is claimed again.`,
            Cause.fail(failure),
          ).pipe(Effect.as(true)),
        ),
      );
      if (!owned) {
        yield* Effect.logWarning(
          `Workspace build job ${job.id} failed after this worker's claim (${claim.workerId}, claim ${String(claim.attemptCount)}) was taken over: ${jobError.message}. Nothing is recorded over the claim that holds it now.`,
        );
      }
    });

  // Phase B failed (or was interrupted): the job stays succeeded. The runtime row is written only
  // while this worker still owns the launch, and the attempt only when that write landed: an
  // adopted or preempted launch is its adopter's (review 6 #8). Every step swallows its own
  // failure so the originating error is the one that propagates.
  const launchFailureCleanup = (jobError: WorkspaceBuildJobProcessingError) =>
    Effect.gen(function* () {
      if (job.runId === null) {
        return;
      }
      const runId = job.runId;
      const written = yield* failedRuntimeRow(runId, jobError).pipe(
        Effect.as("written" as const),
        Effect.catchIf(
          (failure) =>
            failure instanceof WorkspaceRuntimeInstanceRepoInvariantError &&
            failure.message === LAUNCH_OWNERSHIP_LOST_MESSAGE,
          () => Effect.succeed("ownership-lost" as const),
        ),
        Effect.catch((failure) =>
          Effect.logWarning(
            "Workspace build job failed runtime-instance update failed; continuing.",
            Cause.fail(failure),
          ).pipe(Effect.as("failed" as const)),
        ),
      );
      if (written === "ownership-lost") {
        launchOwnership.lost = true;
        yield* Effect.logWarning(
          `Launch of run ${runId} failed after its launch ownership was taken over (${jobError.message}); the launch is left as its adopter recorded it.`,
        );
        return;
      }
      yield* attempts
        .markAttemptFailed({ id: runId })
        .pipe(swallowingFailure("mark-attempt-failed update"));
      // The executor was kept and its record written: whoever stops retained launches is told.
      const retained =
        jobError.cause instanceof LaunchRetainedError ? jobError.cause.identity : undefined;
      const onLaunchRetained = options.onLaunchRetained;
      if (written === "written" && retained !== undefined && onLaunchRetained !== undefined) {
        yield* Effect.sync(() => onLaunchRetained(runId, retained.adapter)).pipe(
          swallowingFailure("retained-launch notification"),
        );
      }
    });

  const markSucceeded = (fields: {
    readonly builderId: string;
    readonly resultPayload: WorkspaceBuild;
    readonly publication: WorkspacePublication;
  }) =>
    jobStates.markJobSucceeded({ id: job.id, claim, ...fields }).pipe(
      Effect.mapError(toWorkspaceBuildJobProcessingError),
      Effect.map((succeeded) => succeeded !== null),
    );

  const authorizeScope = (scope: NativePublicationKey["scope"] | null) =>
    Effect.gen(function* () {
      if (scope === null) return;
      const attempt =
        job.runId === null
          ? undefined
          : yield* attempts
              .getAttemptById(job.runId)
              .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
      const domains = yield* Effect.serviceOption(ResourceDomainRepo);
      if (
        attempt === undefined ||
        (scope.kind === "owner"
          ? scope.ownerUserId !== attempt.ownerUserId
          : Option.isNone(domains) ||
            !(yield* domains.value
              .canUseImages(scope.domainId, attempt.ownerUserId)
              .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError))))
      ) {
        return yield* workspaceBuildJobProcessingError({
          errorCode: "image-scope-unavailable",
          message: "Image scope not found.",
        });
      }
    });

  // Phase A: build the image, publish it, and mark the job succeeded.
  const buildAndPublish = Effect.gen(function* () {
    if (job.runId !== null) {
      yield* attempts
        .markAttemptRunning({ id: job.runId })
        .pipe(swallowingFailure("mark-attempt-running update"));
    }

    const createdSpec = yield* Schema.decodeUnknownEffect(newWorkspaceSchema)(
      job.requestPayload,
    ).pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
    // The workspace's pinned network policy ("Apply updated policy" replaces it), so runtime
    // selection and the launch both see the policy the workspace runs under now. A pinned policy
    // that cannot be read fails the launch: it never runs under an older one.
    const pinnedSpec = yield* withPinnedEgressPolicy(
      createdSpec,
      yield* pinnedEgressPolicy(job.runId),
    ).pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
    // The control scope the create named for this run's executor: only a runtime that gives its
    // executors one takes the launch, and the executor mounts that scope, where its caller may
    // already serve capture.sock and session.sock. Read strictly: a launch that lost it would
    // mount another scope, whose sockets nobody serves.
    const controlScope =
      job.runId === null
        ? undefined
        : ((yield* attempts
            .getAttemptById(job.runId)
            .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError)))?.controlScope ?? undefined);

    const selection = yield* Effect.try({
      try: () =>
        selectRuntimeAdapter({
          blueprint: pinnedSpec,
          adapters: options.runtimes.map((runtime) => runtime.adapter),
          defaultAdapterId: options.defaultRuntimeAdapterId,
          ...(controlScope === undefined ? {} : { controlScope }),
        }),
      catch: toWorkspaceBuildJobProcessingError,
    });
    const selectedAdapterId = selection.adapterId;
    // Built and launched as the runtime that took it (a preferred runtime's fallback included).
    const spec = selection.blueprint;
    // Every way this phase ends with a publication (a native snapshot, a reused plan, a fresh
    // build) hands the launch the attempt's control scope through here, so none can drop it.
    const withControlScope = <A extends object>(fields: A) => ({ ...fields, controlScope });
    const runtime = options.runtimes.find(
      (candidate) => candidate.adapter.id === selectedAdapterId,
    );
    if (runtime === undefined)
      return yield* toWorkspaceBuildJobProcessingError(
        new Error("Selected runtime is not registered."),
      );
    const scope = job.imageScope ?? null;
    yield* authorizeScope(scope);
    if (runtime.kind === "boat-native") {
      if (job.runId === null || scope === null)
        return yield* workspaceBuildJobProcessingError({
          errorCode: "native-consumer-missing",
          message: "Native publication needs a durable run and authorized image scope.",
        });
      const consumer = yield* Schema.decodeUnknownEffect(nativeArtifactConsumerSchema)({
        runId: job.runId,
        runtimeInstanceId: job.runId,
      }).pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
      const renew = jobStates
        .recordJobProgress({ id: job.id, claim, leaseDurationMs: options.leaseDurationMs })
        .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
      if (!(yield* renew)) return null;
      const lost = yield* Deferred.make<void>();
      const heartbeat = renew.pipe(
        Effect.flatMap((held) => (held ? Effect.void : Deferred.succeed(lost, undefined))),
        Effect.repeat(Schedule.spaced(Math.max(100, Math.floor(options.leaseDurationMs / 3)))),
      );
      const acquire = Effect.gen(function* () {
        for (;;) {
          if (!(yield* renew)) return null;
          yield* authorizeScope(scope);
          const result = yield* Effect.result(runtime.artifacts.acquire({ spec, scope, consumer }));
          if (Result.isSuccess(result)) return result.success;
          const error = result.failure;
          if (!(error instanceof NativeCatalogError) || error.code !== "publication-pending")
            return yield* toWorkspaceBuildJobProcessingError(error);
          yield* Effect.sleep(Math.min(5000, Math.max(100, options.leaseDurationMs / 3)));
        }
      });
      const publication = yield* Effect.raceFirst(
        acquire,
        Effect.raceFirst(
          heartbeat.pipe(Effect.as(null)),
          Deferred.await(lost).pipe(Effect.as(null)),
        ),
      );
      if (publication === null || !(yield* renew)) return null;
      yield* authorizeScope(scope);
      const family = nativeWorkspaceInstallation(spec).family;
      const resultPayload: WorkspaceBuild = {
        builder: { id: family, osFamily: family },
        artifacts: [
          {
            kind: "boat-native-snapshot",
            name: publication.snapshot.identity.name,
            publicationId: publication.publicationId,
            snapshot: publication.snapshot,
          },
        ],
        metadata: {
          notes: [],
          planHash: publication.evidence.recipeHash,
          imageProbe: publication.evidence.imageProbe,
        },
      };
      if (!(yield* markSucceeded({ builderId: "boat-native", resultPayload, publication })))
        return null;
      return withControlScope({
        prepared: preparedPublication(runtime.adapter, publication),
        spec,
        planned: null,
        scope,
        imageProbe: publication.evidence.imageProbe,
      });
    }
    const imageBuilder = runtime.imageBuilder;
    const prepare = (image: PublishedImage, resultPayload: WorkspaceBuild): PreparedPublication => {
      const publication = parseLegacyWorkspacePublication({
        publicationId: job.id,
        image,
        evidence: {
          ...(resultPayload.metadata?.planHash === undefined
            ? {}
            : { planHash: resultPayload.metadata.planHash }),
          ...(resultPayload.metadata?.imageProbe === undefined
            ? {}
            : { imageProbe: resultPayload.metadata.imageProbe }),
        },
      });
      if (runtime.kind === "oci" && publication.kind === "oci")
        return preparedPublication(runtime.adapter, publication);
      if (runtime.kind === "microvm" && publication.kind === "microvm")
        return preparedPublication(runtime.adapter, publication);
      throw new Error("Publication kind does not match selected runtime.");
    };
    // Plan once: the hash both keys the reuse lookup and names the publish. A planner that throws
    // is treated like no planner — the full build surfaces the real error.
    const planned =
      imageBuilder.plan === undefined
        ? null
        : yield* Effect.try(() => imageBuilder.plan?.(spec) ?? null).pipe(
            Effect.catch(() => Effect.succeed(null)),
          );

    const reuse =
      planned === null || runtime.kind !== "oci"
        ? null
        : yield* attemptPlanHashReuse({
            job,
            spec,
            planned,
            registryClient: options.registryClient,
            readProbe: imageBuilder.readProbe,
          });

    if (reuse !== null) {
      const owned = yield* markSucceeded({
        builderId: reuse.builderId,
        resultPayload: reuse.resultPayload,
        publication: prepare(reuse.publishedImage, reuse.resultPayload).publication,
      });
      if (!owned) {
        return null;
      }

      yield* Effect.logInfo(
        `Workspace image plan unchanged (hash ${reuse.planHash}); skipped build and publish, reusing ${reuse.publishedImage.digestReference}.`,
      );

      return withControlScope({
        prepared: prepare(reuse.publishedImage, reuse.resultPayload),
        spec,
        planned,
        scope,
        imageProbe: reuse.resultPayload.metadata?.imageProbe,
      });
    }

    // Publish under plan-keyed coordinates — one repository per OS family, one tag per plan hash —
    // so the next job with this plan finds the image by name as well as by hash, and a registry
    // holds one image per distinct plan instead of one per workspace. Without a planner the
    // client's requested name is all there is.
    const coordinates =
      planned === null
        ? { repository: job.repository, tag: job.tag }
        : planImageCoordinates(planned);

    // No publish of this plan on record (a fresh database), but an earlier build of it may still
    // be in the store under its plan coordinates (a Docker Engine keeps its images): use it
    // instead of building it again. Best-effort, like the reuse above: anything that fails here
    // falls through to the build.
    const found =
      planned === null || imageBuilder.findPublished === undefined
        ? null
        : yield* runtimeCall(
            "looking for the plan's image in the store",
            () =>
              imageBuilder.findPublished?.({
                planned,
                repository: coordinates.repository,
                tag: coordinates.tag,
              }) ?? Promise.resolve(null),
          ).pipe(
            Effect.catch((error) =>
              Effect.logDebug(
                "Workspace build job: looking for the plan's image in the store failed; building it.",
                Cause.fail(error),
              ).pipe(Effect.as(null)),
            ),
          );

    // The build reports its progress (step N of M, when it last wrote output) to `latest`. A
    // heartbeat beside it writes what changed to the job row, and renews the claim's lease (with
    // or without new progress) while the build runs, so a long push or a quiet step never loses
    // the claim to another worker. The build itself is bounded: the builder stops a build that
    // goes silent (its stall bound), and the worker stops one that runs past
    // `imageBuildMaxMs` whatever it prints. A heartbeat that finds the claim gone (taken over, or
    // the job cancelled by a stop) stops the build: nothing it makes could be recorded.
    let latest: ImageBuildProgress | undefined;
    const progressIntervalMs = Math.max(
      100,
      options.buildProgressIntervalMs ?? DEFAULT_BUILD_PROGRESS_INTERVAL_MS,
    );
    const imageBuildMaxMs = options.imageBuildMaxMs ?? DEFAULT_IMAGE_BUILD_MAX_MS;
    const claimLost = yield* Deferred.make<void>();
    const heartbeat = Effect.gen(function* () {
      let written: ImageBuildProgress | undefined;
      let writtenAtMs = yield* Clock.currentTimeMillis;
      // The lease this worker last renewed runs until then; the claim was just taken.
      let heldUntilMs = writtenAtMs + options.leaseDurationMs;
      for (;;) {
        yield* Effect.sleep(progressIntervalMs);
        const nowMs = yield* Clock.currentTimeMillis;
        const progress = latest;
        const changed = progress !== undefined && progress !== written;
        if (!changed && nowMs - writtenAtMs < options.leaseDurationMs / 3) continue;
        written = progress;
        writtenAtMs = nowMs;
        const held = yield* jobStates
          .recordJobProgress({
            id: job.id,
            claim,
            ...(changed ? { progress } : {}),
            leaseDurationMs: options.leaseDurationMs,
          })
          .pipe(
            Effect.tap((renewed) =>
              renewed
                ? Effect.sync(() => (heldUntilMs = nowMs + options.leaseDurationMs))
                : Effect.void,
            ),
            // A failed write leaves the last lease standing: the build goes on while it holds,
            // and stops once it may have run out, since another worker may then take the job.
            Effect.catch((error) =>
              nowMs < heldUntilMs
                ? Effect.logWarning(
                    "Workspace build job record-build-progress update failed; continuing while the lease holds.",
                    error,
                  ).pipe(Effect.as(true))
                : Effect.logError(
                    "Workspace build job lease could not be renewed before it ran out; stopping the build.",
                    error,
                  ).pipe(Effect.as(false)),
            ),
          );
        if (!held) {
          yield* Deferred.succeed(claimLost, undefined);
          return;
        }
      }
    });
    const build = Effect.tryPromise({
      try: (signal) =>
        imageBuilder.buildAndPublish({
          spec,
          repository: coordinates.repository,
          tag: coordinates.tag,
          buildId: job.id,
          onProgress: (progress) => {
            latest = progress;
          },
          signal,
        }),
      catch: toWorkspaceBuildJobProcessingError,
    }).pipe(
      Effect.timeoutOrElse({
        duration: imageBuildMaxMs,
        orElse: () =>
          Effect.fail(
            workspaceBuildJobProcessingError({
              message: `The workspace image build ran past its bound of ${String(Math.round(imageBuildMaxMs / 60_000))} min (WORKSPACE_IMAGE_BUILD_MAX_MS) ${describeImageBuildStep(latest)} and was stopped. A step that never ends, such as a dotfiles install.sh that loops while it prints, does this.`,
              errorCode: IMAGE_BUILD_TIMEOUT_CODE,
            }),
          ),
      }),
    );
    const builtOrLost =
      found ??
      (yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            heartbeat.pipe(
              logFailure(`Workspace build job ${job.id}: its build heartbeat stopped.`),
            ),
          );
          return yield* Effect.raceFirst(build, Deferred.await(claimLost).pipe(Effect.as(null)));
        }),
      ));
    if (builtOrLost === null) {
      // The claim is gone (another worker holds the job, or a stop cancelled it): the build was
      // stopped, and nothing is recorded over whoever holds the job now.
      return null;
    }
    const { publishedImage, build: compileResult } = builtOrLost;
    if (found !== null) {
      yield* Effect.logInfo(
        `Workspace image plan ${planned?.planHash ?? "?"} was already in the store; reusing ${found.publishedImage.digestReference} without a build.`,
      );
    }

    const owned = yield* markSucceeded({
      builderId: compileResult.builder.id,
      resultPayload: compileResult,
      publication: prepare(publishedImage, compileResult).publication,
    });
    if (!owned) {
      return null;
    }

    return withControlScope({
      prepared: prepare(publishedImage, compileResult),
      spec,
      planned,
      scope,
      imageProbe: compileResult.metadata?.imageProbe,
    });
  });

  // A defect is recorded as a failure too, so it never leaves the job claimed by a build that is
  // gone. An interruption alone records nothing: the claim's lease lapses and the job is claimed
  // again.
  const built = yield* buildAndPublish.pipe(
    Effect.onError((cause) => {
      const error = failureOfCause(
        cause,
        () => new Error("The workspace build failed unexpectedly."),
      );
      return error === undefined ? Effect.void : buildFailureCleanup(error);
    }),
  );
  if (built === null) {
    // Another worker holds the job now (this claim's lease expired under the build): it builds and
    // launches the run; this worker launches nothing and records nothing over it.
    yield* Effect.logWarning(
      `Workspace build job ${job.id} is no longer held by this worker's claim (${claim.workerId}, claim ${String(claim.attemptCount)}); its success was not recorded and the run is not launched from here.`,
    );
    return null;
  }
  const { prepared, spec, planned, scope, imageProbe, controlScope } = built;
  const publication = prepared.publication;

  // Phase B: launch the runtime instance and record its state.
  const stager = options.launchMaterialStager ?? hostDirectoryLaunchMaterialStager;
  // What the launch boots from, recorded with its first row: every stop path decides whether to
  // drain from it (a capture-sourced executor holds unsaved work).
  const sourceKind = spec.sources.workspace.kind;
  // The daemon this executor boots, as the image plan copies it in, and whether it has sealantd's
  // recovery boot: recovery restarts a retained executor in place only when it does (a daemon
  // without it would run its ordinary boot over the work its disk holds). Unknown stays unknown.
  const daemonImage =
    publication.kind === "boat-native"
      ? publication.evidence.runtime.source
      : planned === null
        ? undefined
        : sealantdImageOfContainerfile(planned.containerfile);
  const daemonRecoveryBoot =
    publication.kind === "boat-native"
      ? publication.evidence.daemonRecovery === "supported"
      : sealantdHasRecoveryBoot(daemonImage, options.recoveryBootImages ?? []);
  // Launch ownership: from the first `pending` row until the terminal launch write, the row names
  // this launch as its owner under a lease the heartbeat below renews. The build job is already
  // `succeeded`, so nothing else would ever look at this launch again if the worker died: a
  // `pending` row whose ownership lapsed is adopted by the stranded-launch sweep as a retained
  // launch (drained, preserved before its deadline, recovered, stopped). Every write the launch
  // makes after this one is fenced on the ownership, so a launch that was adopted in between
  // (a worker stalled past its lease) never writes over the adoption.
  const launchOwner = `${options.workerId}:${job.id}:${randomUUID()}`;
  const launchLeaseMs = Math.max(1_000, options.launchLeaseMs ?? DEFAULT_LAUNCH_LEASE_MS);
  // The executor's identity once the adapter reported it (`onStarted` / `onReady`).
  let startedIdentity: RuntimeLaunchIdentity | undefined;
  // Nothing was launched because the recovery credential could not be stored: the sealed job
  // secret is the only durable copy of it, so it is not cleared.
  let keepSealedSecret = false;
  const preservationLeadMs = Math.max(
    0,
    options.preservationLeadMs ?? DEFAULT_CAPTURE_DEADLINE_SETTINGS.leadMs,
  );
  const launchAndRecord = Effect.gen(function* () {
    yield* authorizeScope(scope);
    // A per-person launch (its capture source names an owner map) needs a daemon that applies the
    // map; one that does not would ignore it, restore everything root's and keep
    // no-new-privileges. Refused before anything is written or started.
    const ownerMapRefusal = ownerMapLaunchRefusal(spec, imageProbe);
    if (ownerMapRefusal !== undefined) {
      return yield* toWorkspaceBuildJobProcessingError(ownerMapRefusal);
    }
    // Why this launch stops waiting on its executor, when something decides it must: its
    // ownership was taken (the deadline sweep preempted it, or the stranded-launch sweep adopted
    // it), or its runtime's preservation start arrived before it settled. A pending launch never
    // holds an executor past the moment its work must start being saved (review 4 #6).
    const abandon = yield* Deferred.make<string>();
    const abandonedLaunch = Deferred.await(abandon).pipe(
      Effect.flatMap((reason) =>
        Effect.fail(
          toWorkspaceBuildJobProcessingError(
            startedIdentity === undefined
              ? new Error(`The launch was abandoned: ${reason}.`)
              : new LaunchRetainedError(
                  startedIdentity,
                  new Error(`The launch was abandoned: ${reason}.`),
                ),
          ),
        ),
      ),
    );
    // The executor's identity as soon as the adapter reports it (its deadline included).
    const started = yield* Deferred.make<RuntimeLaunchIdentity>();
    yield* Effect.forkScoped(
      Deferred.await(started).pipe(
        Effect.flatMap((identity) => {
          const deadline =
            identity.deadline === undefined ? Number.NaN : Date.parse(identity.deadline);
          return Number.isNaN(deadline)
            ? Effect.void
            : Effect.gen(function* () {
                const nowMs = yield* Clock.currentTimeMillis;
                const startsAtMs = deadline - preservationLeadMs;
                yield* Effect.sleep(Math.max(0, startsAtMs - nowMs));
                yield* Deferred.succeed(
                  abandon,
                  `its runtime's preservation starts at ${new Date(startsAtMs).toISOString()} (deadline ${new Date(deadline).toISOString()} less the ${String(Math.round(preservationLeadMs / 1000))} s lead) and the launch had not settled`,
                );
              });
        }),
        logFailure(`Workspace build job ${job.id}: its launch deadline watch stopped.`),
      ),
    );
    if (job.runId !== null) {
      const runId = job.runId;
      // This span is the launch's (`sealant.workspace.launch`): what acts on the executor later
      // (a stop, a sweep, a recovery) links to it.
      const launchTrace = yield* currentTraceCarrier;
      yield* runtimeInstances
        .upsertRuntimeInstance({
          runId,
          status: "pending",
          adapter: prepared.adapterId,
          publication,
          ...(launchTrace === undefined ? {} : { launchTrace }),
          ...(scope === null ? {} : { imageScope: scope }),
          sourceKind,
          launchOwner,
          launchLeaseMs,
          ...(daemonImage === undefined ? {} : { daemonImage }),
          daemonRecoveryBoot,
        })
        .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
      launchOwnership.owner = launchOwner;
      // Renew the ownership while the launch runs (the readiness wait can take minutes). Ends
      // with the launch; a lost renewal is logged, and the fenced writes below find out.
      yield* Effect.forkScoped(
        launches.renewLaunchLease({ runId, owner: launchOwner, leaseMs: launchLeaseMs }).pipe(
          Effect.flatMap((renewed) =>
            renewed
              ? Effect.void
              : Effect.gen(function* () {
                  launchOwnership.lost = true;
                  yield* Effect.logWarning(
                    `Launch of run ${runId}: its launch ownership was taken over (the deadline sweep preempted it, or the stranded-launch sweep adopted it); this worker stops waiting on it and no longer records it.`,
                  );
                  yield* Deferred.succeed(
                    abandon,
                    "its launch ownership was taken over (preempted before its runtime's deadline, or adopted as stranded)",
                  );
                }),
          ),
          // A failed renewal is tried again at the next beat; a defect ends the renewal, said.
          Effect.catch((error) =>
            Effect.logWarning(
              `Launch of run ${runId}: renewing its launch ownership failed.`,
              error,
            ),
          ),
          Effect.repeat(Schedule.spaced(Math.max(250, Math.floor(launchLeaseMs / 3)))),
          Effect.delay(Math.max(250, Math.floor(launchLeaseMs / 3))),
          logFailure(`Launch of run ${runId}: its launch ownership renewal stopped.`),
        ),
      );
    }

    // Labels only (workspace id, owner): lets Kubernetes resources be reconciled per workspace.
    // Best-effort and optional — the WorkspaceRepo is consulted only when present in context.
    const attemptIdentity =
      job.runId === null
        ? undefined
        : yield* Effect.suspend(() => attempts.getAttemptById(job.runId ?? "")).pipe(
            fallingBackTo(`Launch of run ${job.runId}: reading its attempt for labels`, undefined),
          );
    const workspaceRepo = yield* Effect.serviceOption(WorkspaceRepo);
    const workspaceRow =
      job.runId === null || Option.isNone(workspaceRepo)
        ? undefined
        : yield* Effect.suspend(() =>
            workspaceRepo.value.getWorkspaceByAttemptId(job.runId ?? ""),
          ).pipe(
            fallingBackTo(
              `Launch of run ${job.runId}: reading its workspace for labels`,
              undefined,
            ),
          );
    const labelWorkspaceId = workspaceRow?.id;
    // A standby / bindable-mount workspace relaunches with its recorded binds (sealantd ADR-0014):
    // the daemon re-applies them before the harness starts, so a restart keeps its worktree.
    const binds = workspaceRow?.binds ?? [];

    const workspaceCloneAuth = yield* resolveWorkspaceCloneAuth({
      spec,
      gitHubSourceIntegration: options.gitHubSourceIntegration,
    });
    const dotfilesRuntimeEnv = yield* resolveDotfilesRuntimeEnv({
      spec,
      gitHubSourceIntegration: options.gitHubSourceIntegration,
    });
    // Connected-account credentials resolve JUST before launch — blueprints only carry opaque
    // refs, so nothing secret ever sits in job payloads. Post-run sync-backs re-derive the refs
    // from the stored attempt snapshot; the runtime instance row additionally records the
    // NON-secret launch-time injection shapes (env vs file) so a mid-run reconnect that switched
    // an account's payload shape can never make a sync-back trust the wrong file.
    const resolvedCredentials = yield* resolveCredentialInjections({
      blueprint: spec,
      credentialCipher: options.credentialCipher,
    });
    const credentialsHome = spec.runtime.credentialsHome;
    // The launch's hold on its credentialsHome, written as the home's marker and recorded on its
    // row. Derived from the run, so a launch delivered again (a worker restarted mid-launch, an
    // adopted Pod or MicroVM) writes again under the same hold instead of being fenced out by it.
    const homeGeneration =
      job.runId === null ? newHomeGeneration() : launchHomeGeneration(job.runId);
    const { credentialEnv, credentialFiles } = yield* Effect.try({
      try: () =>
        splitCredentialInjections(
          resolvedCredentials.injections,
          credentialsHome === undefined
            ? undefined
            : { home: credentialsHome, generation: homeGeneration },
        ),
      catch: toWorkspaceBuildJobProcessingError,
    });

    // The transient secret channel: unseal, re-validate, then hand it to the stager with the
    // dotfiles archives. For Docker the stager writes a 0600 boot file the adapter bind-mounts
    // read-only. Removed as soon as the workspace is READY (the daemon has consumed it by then),
    // and the sealed row is cleared once this phase settles either way — see the
    // ensuring/finalizer below.
    const secretEnv =
      job.secretEnvSealed === null || job.secretEnvSealed === undefined
        ? undefined
        : yield* unsealSecretEnv(job.secretEnvSealed, options.credentialCipher);

    // A capture executor's boot reads its capture token once, from the secret env file removed
    // once it is ready, and the sealed job row is cleared when this phase settles. Recovering a
    // retained executor boots it again with that token — the one credential the recovery sweep
    // has — so it is kept sealed beside its drain record BEFORE the launch, durably, or the
    // executor is not launched at all (review 5 #4, decision 16): an executor whose recovery
    // credential is not stored could produce work nothing can recover once its daemon ends. A
    // failed write is retried here; one that still fails fails the launch before anything
    // starts, and the sealed job secret is left in place (`keepSealedSecret`).
    if (launchHoldsCaptures(spec)) {
      yield* keepRecoveryCredential({
        runId: job.runId,
        captureToken: secretEnv?.[CAPTURE_TOKEN_SECRET_ENV_NAME],
        cipher: options.credentialCipher,
        retry: options.recoveryCredentialRetry ?? DEFAULT_RECOVERY_CREDENTIAL_RETRY,
      }).pipe(
        // Kept on any end but success, an interrupted or broken write too: the secret is the
        // only copy of the credential until it is stored.
        Effect.onError(() =>
          Effect.sync(() => {
            keepSealedSecret = true;
          }),
        ),
      );
    }
    // A brokered secret's placeholder rides the secret channel under its name; its value never
    // reaches the workspace (it goes to the egress proxy alone, through `egressProxy` below).
    const bootSecretEnv = withBrokeredPlaceholders(secretEnv, spec.brokeredSecrets);
    const {
      dotfilesArchiveDir,
      secretEnvDir,
      secretEnv: passThroughSecretEnv,
    } = yield* Effect.tryPromise({
      try: () =>
        stager.stage({
          spec,
          runId: job.runId,
          ...(bootSecretEnv === undefined ? {} : { secretEnv: bootSecretEnv }),
        }),
      catch: toWorkspaceBuildJobProcessingError,
    });
    // Behind its proxy: what the spec asks for (restricted egress, a brokered secret), a host the
    // workspace holds a durable revocation of (only the proxy refuses a host), and every host-vm
    // workspace, whose VM reaches the network only through it.
    const revokedHosts = yield* storedRevokedHosts(labelWorkspaceId);
    const proxied = needsEgressProxy({ ...spec, revokedHosts }) || prepared.adapterId === "host-vm";
    const egressProxy = proxied
      ? yield* egressProxyLaunchFor({
          runId: job.runId,
          workspaceId: labelWorkspaceId,
          cipher: options.credentialCipher,
          // A spec that asks for no policy (host-vm, or a host revocation alone) may have no row.
          whenUnstored:
            spec.networkPolicy === undefined && (spec.brokeredSecrets ?? []).length === 0
              ? "standard"
              : "refuse",
        })
      : undefined;

    // A stop that arrived before this launch recorded its executor left the executor to it: the
    // request is on the row (`process-workspace-stop.ts`). Each write of the executor reads the row
    // back, so the first one that lands after the request finds it, and the executor goes to a stop
    // at once. A stop that arrives after the executor is recorded finds it there itself.
    let stopHandedOver = false;
    const handOverRequestedStop = (recorded: WorkspaceRuntimeInstance) =>
      Effect.gen(function* () {
        const onLaunchStopRequested = options.onLaunchStopRequested;
        if (
          stopHandedOver ||
          recorded.stopReason === null ||
          recorded.adapter === null ||
          recorded.resourceId === null
        ) {
          return;
        }
        stopHandedOver = true;
        yield* Effect.logInfo(
          `Launch of run ${recorded.runId}: a stop (${recorded.stopReason}) was requested while it launched; its executor ${recorded.resourceId} is handed to the stop.`,
        );
        if (onLaunchStopRequested === undefined) return;
        const request: LaunchStopRequest = {
          runId: recorded.runId,
          adapter: recorded.adapter,
          stopReason: recorded.stopReason,
          ...(labelWorkspaceId === undefined ? {} : { workspaceId: labelWorkspaceId }),
        };
        yield* Effect.sync(() => onLaunchStopRequested(request)).pipe(
          swallowingFailure("stop-request hand-over"),
        );
      });
    const recordReadyIdentity =
      (runId: string) =>
      (identity: RuntimeLaunchIdentity): Effect.Effect<void, LaunchHookError> =>
        Effect.suspend(() => {
          startedIdentity = identity;
          Deferred.doneUnsafe(started, Exit.succeed(identity));
          return runtimeInstances
            .upsertRuntimeInstance({
              runId,
              status: "pending",
              fenceLaunchOwner: launchOwner,
              launchLeaseMs,
              adapter: identity.adapter,
              resourceId: identity.resourceId,
              reference: identity.reference,
              ...(identity.endpoint === undefined ? {} : { endpoint: identity.endpoint }),
              ...(identity.controlScope === undefined
                ? {}
                : { controlScope: identity.controlScope }),
              ...(identity.deadline === undefined
                ? {}
                : { runtimeDeadlineAt: new Date(identity.deadline) }),
              sourceKind,
            })
            .pipe(
              Effect.flatMap(handOverRequestedStop),
              Effect.asVoid,
              Effect.mapError((cause) => new LaunchHookError({ message: cause.message, cause })),
            );
        });

    yield* authorizeScope(scope);
    if (job.runId !== null) {
      const held = yield* launches
        .renewLaunchLease({ runId: job.runId, owner: launchOwner, leaseMs: launchLeaseMs })
        .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
      if (!held) {
        launchOwnership.lost = true;
        yield* Deferred.succeed(abandon, "its launch ownership was lost before dispatch");
      }
    }
    if (yield* Deferred.isDone(abandon)) return yield* abandonedLaunch;
    // When the launch is abandoned (the race below) or the worker shuts down, the adapter's
    // effect is interrupted: it stops waiting instead of booting on behind a launch nobody awaits.
    const runtimeLaunchResult = yield* prepared
      .launch(
        {
          blueprint: spec,
          admissionPins: {
            credentialVersions: [...resolvedCredentials.credentialVersions],
            dotfiles: [],
          },
          ...(workspaceCloneAuth === undefined ? {} : { workspaceCloneAuth }),
          // Worker-resolved dotfiles clone auth rides the TRANSIENT platform launch field, never a
          // blueprint env map: the blueprint is the persisted restart source and must stay free of
          // resolved tokens. A restart re-resolves fresh tokens through this same path.
          ...(Object.keys(dotfilesRuntimeEnv).length === 0
            ? {}
            : { platformEnv: dotfilesRuntimeEnv }),
          ...(Object.keys(credentialEnv).length === 0 ? {} : { credentialEnv }),
          ...(credentialFiles.length === 0 ? {} : { credentialFiles: [...credentialFiles] }),
          ...(dotfilesArchiveDir === undefined ? {} : { dotfilesArchiveDir }),
          ...(secretEnvDir === undefined ? {} : { secretEnvDir }),
          ...(passThroughSecretEnv === undefined ? {} : { secretEnv: passThroughSecretEnv }),
          ...(job.runId === null ? {} : { runId: job.runId }),
          ...(attemptIdentity?.launchId === null || attemptIdentity?.launchId === undefined
            ? {}
            : { launchId: attemptIdentity.launchId }),
          ...(controlScope === undefined ? {} : { controlScope }),
          ...(labelWorkspaceId === undefined ? {} : { workspaceId: labelWorkspaceId }),
          ...(binds.length === 0 ? {} : { binds: [...binds] }),
          ...(egressProxy === undefined ? {} : { egressProxy }),
          ...(attemptIdentity?.ownerUserId === undefined
            ? {}
            : { principalId: attemptIdentity.ownerUserId }),
          // As soon as the executor exists — and again once its daemon answers — its identity is
          // on the row before any later launch step runs: a worker that dies after this leaves a
          // runtime it can be found by (a capture executor is retained from its start).
        },
        job.runId === null
          ? {}
          : {
              onStarted: recordReadyIdentity(job.runId),
              onReady: recordReadyIdentity(job.runId),
            },
      )
      .pipe(
        Effect.mapError((error) => toWorkspaceBuildJobProcessingError(error.cause)),
        // Ready = the daemon has already read the file at boot; nothing may still need it.
        Effect.tap((result) =>
          result.status === "ready" && secretEnvDir !== undefined
            ? Effect.promise(() => stager.removeSecretEnv(job.runId))
            : Effect.void,
        ),
        // Abandoned (see `abandon`): the launch stops waiting and fails; a started executor is kept
        // as a retained launch (never removed here), which the deadline sweep drains.
        (launching) => Effect.raceFirst(launching, abandonedLaunch),
      );

    // Before the instance reads `ready`: nobody acts on the home (a put, a release) until then, so
    // the launch's record can never come back after a release (its row already exists, `pending`,
    // from the launch's start).
    // Only a home the launch took (it wrote at least one login, and the marker with it): a home
    // with no marker must stay free for the first put, which takes it.
    if (
      job.runId !== null &&
      credentialsHome !== undefined &&
      credentialFiles.some((file) => file.home !== undefined) &&
      runtimeLaunchResult.status === "ready"
    ) {
      yield* recordLaunchLoginsOrWarn({
        runId: job.runId,
        home: credentialsHome.path,
        generation: homeGeneration,
        ownerUserId: attemptIdentity?.ownerUserId,
        injections: resolvedCredentials.launchCredentialInjections,
      });
    }

    if (job.runId !== null) {
      const launchedRunId = job.runId;
      yield* runtimeInstances
        .upsertRuntimeInstance({
          runId: launchedRunId,
          status: runtimeLaunchResult.status,
          adapter: runtimeLaunchResult.adapter,
          resourceId: runtimeLaunchResult.resourceId,
          reference: runtimeLaunchResult.reference,
          ...(runtimeLaunchResult.endpoint === undefined
            ? {}
            : { endpoint: runtimeLaunchResult.endpoint }),
          ...(runtimeLaunchResult.controlScope === undefined
            ? {}
            : { controlScope: runtimeLaunchResult.controlScope }),
          launchCredentialInjections: resolvedCredentials.launchCredentialInjections,
          launchedAt: new Date(),
          // The terminal launch write: only while the launch is still this worker's.
          fenceLaunchOwner: launchOwner,
          releaseLaunch: true,
          ...(runtimeLaunchResult.deadline === undefined
            ? {}
            : { runtimeDeadlineAt: new Date(runtimeLaunchResult.deadline) }),
          sourceKind,
        })
        .pipe(
          Effect.tap(handOverRequestedStop),
          // The executor is up; failing to record it must not get it removed. A capture-sourced
          // one is recorded retained (drained, then stopped); anything else fails as before.
          Effect.mapError((cause) =>
            toWorkspaceBuildJobProcessingError(
              launchHoldsCaptures(spec)
                ? new LaunchRetainedError(
                    {
                      adapter: runtimeLaunchResult.adapter,
                      resourceId: runtimeLaunchResult.resourceId,
                      reference: runtimeLaunchResult.reference,
                      ...(runtimeLaunchResult.endpoint === undefined
                        ? {}
                        : { endpoint: runtimeLaunchResult.endpoint }),
                      ...(runtimeLaunchResult.controlScope === undefined
                        ? {}
                        : { controlScope: runtimeLaunchResult.controlScope }),
                      ...(runtimeLaunchResult.deadline === undefined
                        ? {}
                        : { deadline: runtimeLaunchResult.deadline }),
                    },
                    cause,
                  )
                : cause,
            ),
          ),
        );
    }

    if (job.runId !== null) {
      yield* attempts
        .markAttemptSucceeded({ id: job.runId })
        .pipe(swallowingFailure("mark-attempt-succeeded update"));
    }
  });

  // Interrupted after the executor started (a worker shutting down, a cancelled fiber): the
  // executor is kept as a retained launch, as a failure after start would keep it. A worker that
  // dies outright never gets here; its lapsed ownership leads the stranded-launch sweep to the
  // same record.
  const retainOnInterrupt = Effect.suspend(() => {
    const identity = startedIdentity;
    if (job.runId === null || identity === undefined) {
      return Effect.void;
    }
    return launchFailureCleanup(
      toWorkspaceBuildJobProcessingError(
        new LaunchRetainedError(
          identity,
          new Error("The worker launching it was interrupted before the launch finished."),
        ),
      ),
    );
  });

  yield* Effect.scoped(launchAndRecord).pipe(
    // The adapter reads this span as the launch's (`withLaunchTelemetry`), so the daemon's boot
    // continues it.
    Effect.withSpan("sealant.workspace.launch", {
      attributes: {
        "sealant.job_id": job.id,
        "sealant.runtime.adapter": prepared.adapterId,
        ...(job.runId === null ? {} : { "sealant.run_id": job.runId }),
      },
    }),
    Effect.onInterrupt(() => retainOnInterrupt),
    // A defect is cleaned up as a failure: an executor that started is recorded retained, so the
    // retained-launch sweep drains and stops it, never left running unrecorded.
    Effect.onError((cause) => {
      const identity = startedIdentity;
      const error = failureOfCause(cause, () => {
        const defect = new Error("The workspace launch failed unexpectedly.");
        return identity === undefined ? defect : new LaunchRetainedError(identity, defect);
      });
      return error === undefined ? Effect.void : launchFailureCleanup(error);
    }),
    // A successful boot has consumed only the secret file; stop owns the remaining dotfiles cleanup.
    // A failed/interrupted launch removes every staged artifact exactly once so retries restage from
    // the durable request instead of inheriting a partial directory.
    Effect.onExit((exit) =>
      Effect.all(
        [
          job.secretEnvSealed === null || job.secretEnvSealed === undefined || keepSealedSecret
            ? Effect.void
            : jobs.clearSecretEnv(job.id).pipe(swallowingFailure("clear-secret-env update")),
          // A launch its adopter took over keeps its material: the executor is theirs now, and
          // the stop that removes it removes that too.
          launchOwnership.lost
            ? Effect.void
            : Effect.promise(() =>
                Exit.isSuccess(exit)
                  ? stager.removeSecretEnv(job.runId)
                  : stager.removeAll(job.runId),
              ),
        ],
        { discard: true },
      ),
    ),
  );

  return publication;
});

/** The workspace's pinned network policy, when the run belongs to one that has a stored row. */
const pinnedEgressPolicy = (runId: string | null) =>
  Effect.gen(function* () {
    const egress = yield* Effect.serviceOption(WorkspaceEgressRepo);
    const workspaces = yield* Effect.serviceOption(WorkspaceRepo);
    if (runId === null || Option.isNone(egress) || Option.isNone(workspaces)) return undefined;
    const workspace = yield* workspaces.value
      .getWorkspaceByAttemptId(runId)
      .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
    if (workspace === undefined || workspace === null) return undefined;
    return yield* egress.value
      .getPolicy(workspace.id)
      .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
  });

/**
 * The launch's egress proxy hook. A workspace that needs a proxy and cannot have one here (no
 * run, workspace, credential key or egress store) fails before anything starts: it never launches
 * without its proxy.
 */
const egressProxyLaunchFor = (input: {
  readonly runId: string | null;
  readonly workspaceId: string | undefined;
  readonly cipher: CredentialCipherService | undefined;
  readonly whenUnstored: "refuse" | "standard";
}) =>
  Effect.gen(function* () {
    const egress = yield* Effect.serviceOption(WorkspaceEgressRepo);
    if (
      input.runId === null ||
      input.workspaceId === undefined ||
      input.cipher === undefined ||
      Option.isNone(egress)
    ) {
      return yield* toWorkspaceBuildJobProcessingError(
        new Error(
          "This workspace runs behind its own egress proxy, and this worker cannot give it one (it needs the run's workspace, SEALANT_CREDENTIALS_KEY and the egress store).",
        ),
      );
    }
    return egressProxyLaunch({
      runId: input.runId,
      workspaceId: input.workspaceId,
      repo: egress.value,
      cipher: input.cipher,
      whenUnstored: input.whenUnstored,
    });
  });

/** The hosts the workspace holds a durable revocation of; none without the egress store. */
const storedRevokedHosts = (workspaceId: string | undefined) =>
  Effect.gen(function* () {
    const egress = yield* Effect.serviceOption(WorkspaceEgressRepo);
    if (workspaceId === undefined || Option.isNone(egress)) return [];
    const tombstones = yield* egress.value
      .tombstones(workspaceId)
      .pipe(Effect.mapError(toWorkspaceBuildJobProcessingError));
    return tombstones.revokedHosts;
  });
