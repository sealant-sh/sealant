/**
 * What every piece of the worker's Boat shares: its settings' shape, the per-account stack its
 * sweeps and adapter run through, the repositories the pieces read and the errors they fail with.
 * The pieces are under `boat/`; `boat-assembly.ts` composes them onto the worker's graph.
 */
import { CredentialCipher } from "@sealant/credentials";
import {
  NativeCatalogStoreError,
  type SealantDB,
  type ResourceWorkspaceLink,
  type BoatAccountRemovalRepo,
  type BoatAccountRepo,
  type BoatInstallRepo,
  type BoatKeyProofRepo,
  type BoatObjectWalletRepo,
  type BoatRunLaunchRepo,
  type BoatRunRepo,
  type BoatWalletRepo,
  type NativePublicationConsumerRepo,
  type NativePublicationRepo,
  type NativePublicationRetentionRepo,
  type WorkspaceCaptureDeletionRepo,
  type WorkspaceCaptureDrainRepo,
  type WorkspaceCaptureObservationRepo,
  type WorkspaceCaptureRecoveryRepo,
  type WorkspaceRuntimeInstanceRepo,
  type WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeRemainsRepo,
  BoatAccountRepoLayer,
  BoatAccountRemovalRepoLayer,
  BoatWalletRepoLayer,
  BoatObjectWalletRepoLayer,
  BoatInstallRepoLayer,
  BoatRunRepoLayer,
  BoatRunLaunchRepoLayer,
  NativePublicationRepoLayer,
  NativePublicationRetentionRepoLayer,
  NativePublicationConsumerRepoLayer,
  WorkspaceCaptureDrainRepoLayer,
  WorkspaceCaptureObservationRepoLayer,
  WorkspaceCaptureDeletionRepoLayer,
  WorkspaceCaptureRecoveryRepoLayer,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  BoatKeyProofRepoLayer,
} from "@sealant/db";
import type { WorkerEnv } from "@sealant/validators/env";
import {
  BoatAllocationProvider,
  BoatApiError,
  HttpBoatApi,
  BoatSnapshotBuilder,
  DockerBoatTunnel,
  loadPackagedRuntime,
  NativeCatalogError,
  type BoatAccountProvider,
  type BoatAccountStack,
  type BoatAdapterServices,
  type BoatApi,
  type BoatClientFactory,
  type BoatControlMaterial,
  type BoatConvergence,
  type BoatConvergenceSweep,
  type BoatGatewayHost,
  type BoatGuestBinding,
  type BoatKeyProofClient,
  type BoatKeyRefreshOptions,
  type BoatNativeCatalogOptions,
  type BoatNativeCatalogService,
  type BoatResources,
  type BoatResourcesOutcome,
  type BoatResourcesSweep,
  type BoatResult,
  type BoatSecret,
  type BoatSharedStop,
  type BoatVmReconciler,
  type BoatVmSweep,
  type DaemonSentryConfig,
  type NativeCatalogSweep,
  type ResourceRuntime,
  type ResourceSubnets,
  type BoatAccountId,
  type SealantRuntime,
} from "@sealant/workspaces";
import { Duration, Effect, Layer, Schema } from "effect";

import type { WorkerCredentialCipher } from "../../settings/service.js";

/** The Boat settings of the worker's environment that decide what this worker does for Boat. */
export type BoatWorkerEnv = Pick<
  WorkerEnv,
  | "SEALANT_BOAT_API_KEY"
  | "SEALANT_BOAT_API_KEY_FILE"
  | "SEALANT_BOAT_DEPLOYMENT_ID"
  | "SEALANT_BOAT_ORGANIZATION"
  | "SEALANT_BOAT_BUILDER_OWNER"
  | "SEALANT_BOAT_STATE_DIRECTORY"
  | "SEALANT_BOAT_GATEWAY_HOST_ID"
  | "SEALANT_BOAT_GATEWAY_RELAY_HOST"
  | "SEALANT_BOAT_GATEWAY_IMAGE"
  | "DOCKER_SOCKET_PATH"
>;

/** The bounds of one Boat image retention pass, from the worker's clock and settings. */
export interface BoatImageRetention {
  /** A stopped or failed workspace keeps the image it would start from if it stopped since. */
  readonly stoppedSince: Date;
  /** An image something used since is kept. */
  readonly unusedSince: Date;
}

/** Images a retention pass reads per page, and pages at most per account and pass. */
export const RETENTION_PAGE = 50;
export const RETENTION_PAGES = 20;

/** The Docker resource host a resource gateway's containers and networks run on. */
export interface BoatResourceDockerHost {
  readonly subnets: ResourceSubnets | undefined;
  readonly runtime: Pick<ResourceRuntime, "attachExecutor" | "detachExecutor">;
}

/** How the worker makes the builder of one account's images. */
export type BoatSnapshotBuilderFactory = (options: {
  readonly api: BoatApi;
  readonly journalDirectory: string;
  readonly owner: string;
}) => Promise<BoatNativeCatalogOptions["builder"]>;

/**
 * The resource gateway of this deployment, or `undefined` when it has none. The worker's env
 * schema holds its three settings all or nothing, and requires the Docker resource host with them.
 */
export const boatGatewayHost = (
  env: BoatWorkerEnv,
  docker: BoatResourceDockerHost | undefined,
): BoatGatewayHost | undefined => {
  if (env.SEALANT_BOAT_GATEWAY_HOST_ID === undefined) return undefined;
  if (
    env.SEALANT_BOAT_GATEWAY_RELAY_HOST === undefined ||
    env.SEALANT_BOAT_GATEWAY_IMAGE === undefined ||
    docker === undefined ||
    docker.subnets === undefined
  )
    throw new Error("Boat resource reconciliation configuration is incomplete.");
  return {
    hostId: env.SEALANT_BOAT_GATEWAY_HOST_ID,
    relay: { host: env.SEALANT_BOAT_GATEWAY_RELAY_HOST },
    subnets: docker.subnets,
    tunnel: new DockerBoatTunnel({
      gatewayImage: env.SEALANT_BOAT_GATEWAY_IMAGE,
      subnets: docker.subnets,
      resources: docker.runtime,
      dockerSocketPath: env.DOCKER_SOCKET_PATH,
      // The port is published where the worker relays it, never on a public interface.
      publishHost: env.SEALANT_BOAT_GATEWAY_RELAY_HOST,
    }),
  };
};

/** Runs `tasks` at most `limit` at a time. */
export const pooled = async <A>(tasks: readonly (() => Promise<A>)[], limit = 8) => {
  const results: A[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, async () => {
      while (next < tasks.length) {
        const index = next++;
        const task = tasks[index];
        if (task !== undefined) results[index] = await task();
      }
    }),
  );
  return results;
};
/** The production builder: the packaged sealantd runtime, verified against its exact pin, once. */
export const packagedSnapshotBuilder = (): BoatSnapshotBuilderFactory => {
  let bundle: ReturnType<typeof loadPackagedRuntime> | undefined;
  return async (options) => {
    bundle ??= loadPackagedRuntime();
    const loaded = await bundle;
    if (!loaded.ok) throw loaded.error;
    return new BoatSnapshotBuilder({ ...options, runtimeBundle: loaded.value });
  };
};

/**
 * A call on one account's stack failed: its owners could not be built, its repositories or Boat
 * could not be read, or its sweep failed. `cause` is what failed.
 */
export class BoatStackError extends Schema.TaggedError<BoatStackError>()("BoatStackError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Any failure of a stack's call, as {@link BoatStackError}. */
export const stackFailure = (cause: unknown): BoatStackError =>
  cause instanceof BoatStackError
    ? cause
    : new BoatStackError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

/** One call of an account's stack: an effect that fails with {@link BoatStackError}. */
export type StackCall<A> = Effect.Effect<A, BoatStackError>;

/** One account's Boat owners on this worker, and the cursors of its sweeps. */
export interface BoatWorkerStack extends BoatAccountStack {
  /** One page of the VM sweep: the creates its runs left unresolved. */
  readonly reconcileAllocations: (page: {
    readonly limit: number;
    readonly after?: string;
  }) => StackCall<BoatVmSweep>;
  /**
   * One page of Boat's own convergence: the no-VM cases, the cleanup of what a VM Boat no longer
   * has still holds, and the nudge. `stop` is the worker's shared stop, which decides.
   */
  readonly reconcileConvergence:
    | ((page: {
        readonly limit: number;
        readonly after?: string;
        readonly stop: BoatSharedStop;
      }) => StackCall<BoatConvergenceSweep>)
    | undefined;
  /** One tick of the resource sweep; with `live`, a page of live runs is configured first. */
  readonly reconcileResources:
    | ((page: {
        readonly limit: number;
        readonly after?: string;
        readonly live?: { readonly limit: number; readonly after?: string };
      }) => StackCall<BoatResourcesSweep>)
    | undefined;
  /** One page of the account's build journals; nothing for an account that never built here. */
  readonly reconcileCatalog: (() => StackCall<NativeCatalogSweep | undefined>) | undefined;
  /**
   * One retention pass of the account's saved images (`BoatNativeCatalogService.reap`), every
   * page; nothing for an account that never built here.
   */
  readonly reapImages:
    | ((policy: BoatImageRetention) => StackCall<NativeCatalogSweep["entries"] | undefined>)
    | undefined;
  /**
   * The account's catalog whose builder names `wallet` on every request (null: none), whatever the
   * account names now: what builds, verifies and removes the images recorded in that wallet.
   */
  readonly catalogIn: ((wallet: string | null) => StackCall<BoatNativeCatalogService>) | undefined;
  /**
   * Reconciles one image build made before sealant recorded wallets, with a catalog of its own
   * whose builder finds the wallet the build is in (and records it), or records it unreachable.
   */
  readonly reconcileBuild: ((publicationId: string) => StackCall<void>) | undefined;
  /** Where each of the sweeps above stopped last; the next tick starts there. */
  readonly cursors: {
    vm?: string | undefined;
    convergence?: string | undefined;
    resource?: string | undefined;
    liveResource?: string | undefined;
    catalog?: string | undefined;
  };
}

export interface BoatStack extends BoatWorkerStack {
  readonly reach: (() => StackCall<readonly ResourceWorkspaceLink[]>) | undefined;
  readonly reopenCarriers: (() => StackCall<{ readonly runIds: readonly string[] }>) | undefined;
  readonly verifyBearers:
    | (() => StackCall<{ readonly checked: number; readonly unopened: readonly string[] }>)
    | undefined;
  readonly applyLink: ((runId: string) => StackCall<BoatResourcesOutcome>) | undefined;
}

/** The worker's Boat settings could not be assembled into what it runs (a refusal, not a blip). */
export class BoatAssemblyError extends Schema.TaggedError<BoatAssemblyError>()(
  "BoatAssemblyError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/**
 * The repositories the assembly reads itself (which account a run, a VM or an image belongs to,
 * the install's wallet, the full checks), and the ones each account's adapter reads, built once
 * over the worker's pool. Each account's Boat owners bring their own.
 */
export type AssemblyRepoServices =
  | BoatAccountRepo
  | BoatAccountRemovalRepo
  | BoatWalletRepo
  | BoatObjectWalletRepo
  | BoatInstallRepo
  | BoatKeyProofRepo
  | BoatRunRepo
  | BoatRunLaunchRepo
  | NativePublicationRepo
  | NativePublicationConsumerRepo
  | NativePublicationRetentionRepo
  | WorkspaceCaptureDrainRepo
  | WorkspaceCaptureObservationRepo
  | WorkspaceCaptureDeletionRepo
  | WorkspaceCaptureRecoveryRepo
  | WorkspaceRuntimeInstanceRepo
  | WorkspaceRuntimeLaunchRepo
  | WorkspaceRuntimeRemainsRepo;

export const AssemblyRepos: Layer.Layer<AssemblyRepoServices, never, SealantDB> = Layer.mergeAll(
  BoatAccountRepoLayer.layer,
  // The account directory reads removals too (`BoatAccountRepos`).
  BoatAccountRemovalRepoLayer.layer,
  BoatWalletRepoLayer.layer,
  BoatObjectWalletRepoLayer.layer,
  BoatInstallRepoLayer.layer,
  BoatKeyProofRepoLayer.layer,
  BoatRunRepoLayer.layer,
  // The adapter's launch reads (`BoatAdapterServices`) run on the assembly's repositories.
  BoatRunLaunchRepoLayer.layer,
  NativePublicationRepoLayer.layer,
  NativePublicationConsumerRepoLayer.layer,
  NativePublicationRetentionRepoLayer.layer,
  WorkspaceCaptureDrainRepoLayer.layer,
  WorkspaceCaptureObservationRepoLayer.layer,
  WorkspaceCaptureDeletionRepoLayer.layer,
  WorkspaceCaptureRecoveryRepoLayer.layer,
  WorkspaceRuntimeInstanceRepoLayer.layer,
  WorkspaceRuntimeLaunchRepoLayer.layer,
  WorkspaceRuntimeRemainsRepoLayer.layer,
);

/** What the assembly runs its own reads on. */
export type AssemblyServices = SealantDB | CredentialCipher | Layer.Success<typeof AssemblyRepos>;

/** What the assembly needs of the worker's graph: its database, its cipher and its control runtime. */
export type BoatAssemblyRequirements =
  | SealantDB
  | CredentialCipher
  | WorkerCredentialCipher
  | SealantRuntime;

/**
 * One account's Boat owners. Its adapter runs on them and on the assembly's repositories
 * (`BoatAdapterServices`).
 */
export type StackServices =
  | Exclude<BoatAdapterServices, Layer.Success<typeof AssemblyRepos>>
  | BoatResources
  | BoatControlMaterial
  | BoatConvergence
  | BoatVmReconciler
  | BoatGuestBinding;

/** The per-account values one account's Boat owners are built from. */
export const accountValues = (provider: BoatAccountProvider): Layer.Layer<BoatAllocationProvider> =>
  Layer.succeed(BoatAllocationProvider, {
    deploymentId: provider.deploymentId,
    ...(provider.accountId === null ? {} : { accountId: provider.accountId }),
    api: provider.api,
  });

/** What the worker's Boat assembly is made from: its settings, and what a test swaps in. */
export interface BoatAssemblyInput {
  readonly env: BoatWorkerEnv;
  /** The worker's Docker resource host, where it has one. */
  readonly docker: BoatResourceDockerHost | undefined;
  /** Where workspace daemons report telemetry, when configured on the worker. */
  readonly daemonTelemetry?: DaemonSentryConfig;
  /**
   * The builder of Boat images. Absent, it is built on the packaged sealantd runtime, whose exact
   * pinned bytes only a staged release carries; a test supplies its own.
   */
  readonly snapshotBuilder?: BoatSnapshotBuilderFactory;
  /** How a Boat key is opened into a client. Absent: Boat's real API; a test supplies a fake. */
  readonly clientFor?: BoatClientFactory;
  /** How often a stored account's key revision is read again. Default 10 s. */
  readonly revisionCheckMs?: number;
  /** How a key is opened for its report's check. Absent: Boat's real API; a test supplies a fake. */
  readonly keyClientFor?: BoatKeyRefreshOptions["clientFor"];
  /** How a key is opened for a full check's sweep. Absent: Boat's real API; a test supplies a fake. */
  readonly proofClientFor?: (
    credential: BoatSecret,
    options?: { readonly organization?: string },
  ) => BoatResult<BoatKeyProofClient>;
}

/**
 * How long an account's Boat owners, or one wallet's image catalog, stay built with nothing using
 * them. Boat's sweeps use the owners of every account with runs on each tick (every 30 s), so this
 * releases only an account nothing has touched for a while; its next use builds them again.
 */
export const BOAT_OWNERS_IDLE = Duration.minutes(10);

/** An account's Boat owners, or one of its image catalogs, could not be built. */
export class BoatOwnersUnavailable extends Schema.TaggedError<BoatOwnersUnavailable>()(
  "BoatOwnersUnavailable",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/** An account's key in the maps below: the install's own account is `""`. */
export const accountKey = (accountId: BoatAccountId): string => accountId ?? "";
export const accountOfKey = (key: string): BoatAccountId => (key === "" ? null : key);

/** A catalog's key: its account's, and the wallet its builder names (`""`: none). */
export const catalogKey = (accountId: BoatAccountId, wallet: string | null): string =>
  `${accountKey(accountId)}\u0000${wallet ?? ""}`;

/** A catalog whose owners could not be built, as its callers' catalog failure. */
export const catalogUnavailable = (error: BoatOwnersUnavailable) =>
  Effect.fail(new NativeCatalogError({ code: "mechanism-failed", detail: error.message }));

/**
 * A catalog pin's write refused because the account's owners cannot be built: the store's own
 * `account-unavailable`, which its callers retry. The owners' reason is logged here, since the
 * store error carries only its code.
 */
export const catalogStoreUnavailable =
  (operation: "markConsumer" | "release") => (error: BoatOwnersUnavailable) =>
    Effect.logWarning(
      `Boat catalog ${operation}: the account's owners are unavailable`,
      error,
    ).pipe(
      Effect.andThen(
        Effect.fail(new NativeCatalogStoreError({ operation, code: "account-unavailable" })),
      ),
    );

/** The error a check reports when a test's process has no client for it. */
export const missingCheckClient = new BoatApiError({
  operation: "credential",
  status: null,
  code: "check_client_missing",
});

/** A process given any client factory of its own (a test) never reaches Boat's real API. */
export const boatClientsFaked = (input: BoatAssemblyInput): boolean =>
  input.clientFor !== undefined ||
  input.keyClientFor !== undefined ||
  input.proofClientFor !== undefined;

/**
 * The key check's client: Boat's real API only in production, where no client factory is given.
 * A process given its own (`clientFor`, a test's fake) checks only through `keyClientFor`, and
 * without one resolves nothing: it never reaches Boat's real API by default.
 */
export const boatCheckClient =
  (input: BoatAssemblyInput) =>
  (credential: BoatSecret): ReturnType<NonNullable<BoatAssemblyInput["keyClientFor"]>> =>
    input.keyClientFor !== undefined
      ? input.keyClientFor(credential)
      : input.clientFor === undefined
        ? HttpBoatApi.create({ credential, timeoutMs: 10_000 })
        : { ok: false, error: missingCheckClient };
