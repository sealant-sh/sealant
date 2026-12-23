import { Cause, Duration, Effect, Exit, Layer, Option, Result, Schema } from "effect";

import {
  NodeNotFoundError,
  NodeOfflineError,
  NodeOwnershipError,
  NodePairingService,
  NodeWssClient,
} from "../../nodes/index.js";
import {
  abandonLaunch,
  completeReadyLaunch,
  failLaunch,
  reportStartedLaunch,
  type RuntimeLaunchIdentity,
} from "../launch-retention.js";
import {
  parseRuntimeAdapterLaunchInput,
  parseRuntimeAdapterSupportInput,
  type RuntimeAdapter,
  type RuntimeAdapterLaunchInput,
  type RuntimeAdapterLaunchResult,
  type RuntimeAdapterSupport,
  type RuntimeAdapterSupportInput,
} from "../runtime-adapter.js";
import { adapterFail, type RuntimeAdapterError, runtimeAdapterError } from "../runtime-call.js";
import { nodeStreamToDuplex } from "./duplex.js";
import { buildPairedNodeLifecycleOps } from "./lifecycle-ops.js";
import {
  formatPairedNodeEndpoint,
  formatPairedNodeResourceId,
  PairedNodeRuntimeAdapter,
  type PairedNodeOwnerResolver,
  type PairedNodeResourceTunnelLifecycle,
  type PairedNodeRunIdResolver,
  type PairedNodeRuntimeAdapterService,
} from "./service.js";

const PAIRED_NODE_LAUNCH_TIMEOUT = Duration.minutes(5);
const PAIRED_NODE_LIFECYCLE_TIMEOUT = Duration.seconds(60);
const MAX_WATCH_REPORTED_ENTRIES = 4096;

const nodeLaunchRpcResultSchema = Schema.Struct({
  resourceId: Schema.NonEmptyString,
  reference: Schema.NonEmptyString,
  status: Schema.Literals(["pending", "running", "ready"]),
  controlScope: Schema.optionalKey(Schema.NonEmptyString),
});

const decodeLaunchRpcResult = Schema.decodeUnknownOption(nodeLaunchRpcResultSchema);

const codedError = (code: string, message: string): Error & { readonly code: string } =>
  Object.assign(new Error(message), { code });

const supportsBlueprint = (input: RuntimeAdapterSupportInput): RuntimeAdapterSupport => {
  const parsed = parseRuntimeAdapterSupportInput(input);
  const { blueprint } = parsed;
  const family = blueprint.target.runtime.family;
  if (family !== "paired-node" && family !== "auto") {
    return {
      supported: false,
      reason: "unsupported-runtime",
      message: `PairedNodeRuntimeAdapter only serves target.runtime.family 'paired-node' (got '${family}').`,
    };
  }
  const nodeId = blueprint.runtime.nodeId?.trim();
  if (nodeId === undefined || nodeId.length === 0) {
    return {
      supported: false,
      reason: "unsupported-runtime",
      message: "Paired node workspaces require blueprint.runtime.nodeId.",
    };
  }
  if (
    blueprint.runtime.nodeRuntime === "docker" &&
    blueprint.networkPolicy?.requireVmIsolation === true
  ) {
    return {
      supported: false,
      reason: "unsupported-runtime",
      message:
        "VM isolation (requireVmIsolation) cannot be combined with nodeRuntime 'docker' on a paired compute node; use 'host-vm'.",
    };
  }
  const sourceKind = blueprint.sources.workspace.kind;
  if (sourceKind === "mount" || sourceKind === "standby" || blueprint.sources.mounts.length > 0) {
    return {
      supported: false,
      reason: "runtime-requirement-unsupported",
      message: "A paired node workspace cannot bind directories from the control-plane server.",
    };
  }
  if (blueprint.runtime.ociRuntime === "runsc") {
    return {
      supported: false,
      reason: "runtime-requirement-unsupported",
      message: "A paired node workspace cannot run under gVisor (runsc).",
    };
  }
  if (
    blueprint.runtime.envFrom.length > 0 ||
    blueprint.runtime.kubernetes.serviceAccountName !== undefined
  ) {
    return {
      supported: false,
      reason: "runtime-requirement-unsupported",
      message: "A paired node workspace cannot resolve Kubernetes cluster environment references.",
    };
  }
  return { supported: true };
};

export interface PairedNodeRuntimeAdapterOptions {
  readonly ownerResolver?: PairedNodeOwnerResolver;
  readonly runIdResolver?: PairedNodeRunIdResolver;
  readonly resourceTunnel?: PairedNodeResourceTunnelLifecycle;
}

export const makeWith = (
  options: PairedNodeRuntimeAdapterOptions = {},
): Effect.Effect<PairedNodeRuntimeAdapter["Service"], never, NodePairingService | NodeWssClient> =>
  Effect.gen(function* () {
    const pairing = yield* NodePairingService;
    const hub = yield* NodeWssClient;
    const ownerResolver = options.ownerResolver;
    const runIdResolver = options.runIdResolver;
    const resourceTunnel = options.resourceTunnel;
    const runIdByResourceId = new Map<string, string>();

    const rememberResourceRun = (resourceId: string, runId: string | undefined) => {
      if (runId === undefined) return;
      runIdByResourceId.set(resourceId, runId);
      if (runIdByResourceId.size > MAX_WATCH_REPORTED_ENTRIES) {
        const oldest = runIdByResourceId.keys().next().value;
        if (oldest !== undefined) runIdByResourceId.delete(oldest);
      }
    };

    const resolveRunIdForResource = (
      resourceId: string,
    ): Effect.Effect<string | undefined, RuntimeAdapterError> =>
      Effect.gen(function* () {
        const cached = runIdByResourceId.get(resourceId);
        if (cached !== undefined) return cached;
        if (runIdResolver === undefined) return undefined;
        return yield* runIdResolver(resourceId).pipe(Effect.mapError(runtimeAdapterError));
      });

    const assertOwned = (nodeId: string, ownerUserId: string, organizationId?: string | null) =>
      Effect.gen(function* () {
        const asserted = yield* Effect.result(
          pairing.assertNodeOwner({
            nodeId,
            ownerUserId,
            ...(organizationId == null ? {} : { organizationId }),
          }),
        );
        if (Result.isFailure(asserted)) {
          const cause = asserted.failure;
          if (cause instanceof NodeNotFoundError) {
            return yield* new NodeOwnershipError({
              nodeId,
              message: `Compute node '${nodeId}' is not owned by the acting owner or is revoked.`,
            });
          }
          return yield* new NodeOfflineError({ nodeId, message: cause.message });
        }
        return asserted.success;
      });

    const assertOwnedAndConnected = (
      nodeId: string,
      ownerUserId: string,
      organizationId?: string | null,
    ) =>
      Effect.gen(function* () {
        yield* assertOwned(nodeId, ownerUserId, organizationId);
        const live = yield* hub.connectionInfo(nodeId);
        if (live === undefined) {
          return yield* new NodeOfflineError({
            nodeId,
            message: `Compute node '${nodeId}' is offline.`,
          });
        }
        const authorized =
          live.ownerUserId === ownerUserId ||
          (live.scope === "organization" &&
            live.organizationId !== null &&
            organizationId != null &&
            organizationId.length > 0 &&
            live.organizationId === organizationId);
        if (!authorized) {
          return yield* new NodeOwnershipError({
            nodeId,
            message: `Compute node '${nodeId}' does not belong to the acting owner.`,
          });
        }
        return live;
      });

    /**
     * Resolves an organizationId when an already-verified workspace owner operates on their own
     * workspace hosted on an organization-scoped node. Personal nodes always return `undefined`.
     */
    const resolveOrgAccessForExistingWorkspace = (input: {
      readonly nodeId: string;
      readonly ownerUserId: string;
      readonly runId?: string;
      readonly resourceId?: string;
    }): Effect.Effect<string | undefined> =>
      Effect.gen(function* () {
        const live = yield* hub.connectionInfo(input.nodeId);
        if (live === undefined || live.scope !== "organization" || live.organizationId === null) {
          return undefined;
        }
        if (live.ownerUserId === input.ownerUserId) return live.organizationId;
        if (ownerResolver === undefined) return undefined;
        const resolved = yield* ownerResolver({
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          ...(input.resourceId === undefined ? {} : { resourceId: input.resourceId }),
        });
        return resolved === input.ownerUserId ? live.organizationId : undefined;
      });

    /**
     * Resolves and verifies the authoritative workspace owner WITHOUT requiring the node to be
     * currently connected (used by `stop` so durable tunnel teardown persists even offline).
     */
    const resolveOwnedOwner = (input: {
      readonly nodeId: string;
      readonly boundOwnerUserId?: string;
      readonly explicitOwnerUserId?: string;
      readonly runId?: string;
      readonly resourceId?: string;
    }): Effect.Effect<
      { readonly ownerUserId: string; readonly organizationId: string | undefined },
      RuntimeAdapterError
    > =>
      Effect.gen(function* () {
        const direct = input.boundOwnerUserId?.trim() || input.explicitOwnerUserId?.trim();
        const ownerUserId =
          direct !== undefined && direct.length > 0
            ? direct
            : ownerResolver === undefined
              ? undefined
              : yield* ownerResolver({
                  ...(input.runId === undefined ? {} : { runId: input.runId }),
                  ...(input.resourceId === undefined ? {} : { resourceId: input.resourceId }),
                });
        if (ownerUserId === undefined || ownerUserId.trim().length === 0) {
          return yield* adapterFail(
            new NodeOwnershipError({
              nodeId: input.nodeId,
              message: `Paired node operation on '${input.nodeId}' requires an explicit or persisted workspace ownerUserId.`,
            }),
          );
        }
        const organizationId = yield* resolveOrgAccessForExistingWorkspace({
          nodeId: input.nodeId,
          ownerUserId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          ...(input.resourceId === undefined ? {} : { resourceId: input.resourceId }),
        });
        yield* assertOwned(input.nodeId, ownerUserId, organizationId).pipe(
          Effect.mapError(runtimeAdapterError),
        );
        return { ownerUserId, organizationId };
      });

    /**
     * Resolves the authoritative workspace owner for a live lifecycle call, failing closed if absent.
     * NEVER falls back to `live.ownerUserId` (the target node's own owner).
     */
    const resolveAuthorizedOwner = (input: {
      readonly nodeId: string;
      readonly boundOwnerUserId?: string;
      readonly explicitOwnerUserId?: string;
      readonly runId?: string;
      readonly resourceId?: string;
    }): Effect.Effect<
      { readonly ownerUserId: string; readonly organizationId: string | undefined },
      RuntimeAdapterError
    > =>
      Effect.gen(function* () {
        const resolved = yield* resolveOwnedOwner(input);
        yield* assertOwnedAndConnected(
          input.nodeId,
          resolved.ownerUserId,
          resolved.organizationId,
        ).pipe(Effect.mapError(runtimeAdapterError));
        return resolved;
      });

    const lifecycleDeps = {
      pairing,
      hub,
      ownerResolver,
      resourceTunnel,
      runIdByResourceId,
      resolveRunIdForResource,
      assertOwnedAndConnected,
      resolveOwnedOwner,
      resolveAuthorizedOwner,
    };

    const buildAdapter = (boundOwnerUserId?: string): RuntimeAdapter => ({
      id: "paired-node",
      keepsRemains: true,
      supports: supportsBlueprint,

      launch: Effect.fn("sealant.node.launch_workspace")(function* (
        rawInput: RuntimeAdapterLaunchInput,
        hooks,
      ) {
        const input = yield* Effect.try({
          try: () => parseRuntimeAdapterLaunchInput(rawInput),
          catch: runtimeAdapterError,
        });
        const support = supportsBlueprint({ blueprint: input.blueprint });
        if (!support.supported) {
          return yield* adapterFail(codedError(support.reason, support.message));
        }

        const nodeId = input.blueprint.runtime.nodeId;
        if (nodeId === undefined) {
          return yield* adapterFail(
            codedError("unsupported-runtime", "Paired node launch requires runtime.nodeId."),
          );
        }

        // Strictly enforce ActingOwner === node.ownerUserId fail-closed (A27).
        const ownerUserId = boundOwnerUserId ?? input.principalId;
        if (ownerUserId === undefined || ownerUserId.trim().length === 0) {
          return yield* adapterFail(
            new NodeOwnershipError({
              nodeId,
              message: "Paired node launch requires an explicit acting owner (principalId).",
            }),
          );
        }

        const nodeOrganizationId = input.blueprint.runtime.nodeOrganizationId;
        const live = yield* assertOwnedAndConnected(nodeId, ownerUserId, nodeOrganizationId).pipe(
          Effect.mapError(runtimeAdapterError),
        );
        const hubOrgId =
          live.scope === "organization" && live.organizationId !== null
            ? live.organizationId
            : undefined;

        // Fail-closed VM isolation check: never downgrade explicit host-vm or requireVmIsolation,
        // and require positive advertisement of `host-vm` in the node's live capabilities.
        const requiresHostVm =
          input.blueprint.runtime.nodeRuntime === "host-vm" ||
          input.blueprint.networkPolicy?.requireVmIsolation === true;
        const advertisedRuntimes = live.capabilities?.runtimes ?? [];
        if (requiresHostVm && !advertisedRuntimes.includes("host-vm")) {
          return yield* adapterFail(
            codedError(
              "unsupported-runtime",
              `Compute node '${nodeId}' does not advertise host-vm support; refusing to downgrade VM isolation to Docker.`,
            ),
          );
        }

        const requestedLocalRuntime = requiresHostVm
          ? "host-vm"
          : input.blueprint.runtime.nodeRuntime;

        const preparedTunnel =
          resourceTunnel === undefined || input.runId === undefined
            ? undefined
            : yield* resourceTunnel
                .prepareForLaunch({
                  runId: input.runId,
                  ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
                  nodeId,
                  ownerUserId,
                  expectResources: input.blueprint.runtime.resources !== "none",
                })
                .pipe(Effect.mapError((error) => runtimeAdapterError(new Error(error.message))));

        const teardownPreparedTunnel: Effect.Effect<void> =
          preparedTunnel === undefined || resourceTunnel === undefined || input.runId === undefined
            ? Effect.void
            : resourceTunnel
                .teardownForStop({
                  runId: input.runId,
                  nodeId,
                  ownerUserId,
                })
                .pipe(Effect.ignore);

        const rpcAnswer = yield* hub
          .callRpc({
            nodeId,
            ownerUserId,
            ...(hubOrgId === undefined ? {} : { organizationId: hubOrgId }),
            timeout: PAIRED_NODE_LAUNCH_TIMEOUT,
            request: {
              method: "launch",
              params: {
                ...(input.runId === undefined ? {} : { runId: input.runId }),
                ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
                ...(input.launchId === undefined ? {} : { launchId: input.launchId }),
                ...(requestedLocalRuntime === undefined ? {} : { runtime: requestedLocalRuntime }),
                blueprint: input.blueprint,
                publication: input.publication,
                ...(preparedTunnel === undefined ? {} : { resourceTunnel: preparedTunnel }),
                ...(input.workspaceCloneAuth === undefined
                  ? {}
                  : { workspaceCloneAuth: input.workspaceCloneAuth }),
                ...(input.credentialEnv === undefined
                  ? {}
                  : { credentialEnv: input.credentialEnv }),
                ...(input.credentialFiles === undefined
                  ? {}
                  : { credentialFiles: input.credentialFiles }),
                ...(input.platformEnv === undefined ? {} : { platformEnv: input.platformEnv }),
                ...(input.secretEnv === undefined ? {} : { secretEnv: input.secretEnv }),
                ...(input.telemetry === undefined ? {} : { telemetry: input.telemetry }),
                ...(input.binds === undefined ? {} : { binds: input.binds }),
              },
            },
          })
          .pipe(
            Effect.mapError(runtimeAdapterError),
            Effect.onExit((exit) => (Exit.isFailure(exit) ? teardownPreparedTunnel : Effect.void)),
          );

        const decoded = decodeLaunchRpcResult(rpcAnswer);
        if (Option.isNone(decoded)) {
          yield* teardownPreparedTunnel;
          return yield* adapterFail("Paired node returned a malformed launch response.");
        }
        const launched = decoded.value;
        const resourceId = formatPairedNodeResourceId(nodeId, launched.resourceId);
        const endpoint = formatPairedNodeEndpoint(nodeId, launched.resourceId);
        rememberResourceRun(resourceId, input.runId);

        const identity: RuntimeLaunchIdentity = {
          adapter: "paired-node",
          resourceId,
          reference: launched.reference,
          endpoint,
          ...(launched.controlScope === undefined ? {} : { controlScope: launched.controlScope }),
        };

        const cleanup: Effect.Effect<void, RuntimeAdapterError> = hub
          .callRpc({
            nodeId,
            ownerUserId,
            ...(hubOrgId === undefined ? {} : { organizationId: hubOrgId }),
            timeout: PAIRED_NODE_LIFECYCLE_TIMEOUT,
            request: {
              method: "stop",
              params: { resourceId: launched.resourceId, fence: true },
            },
          })
          .pipe(
            Effect.asVoid,
            Effect.mapError(runtimeAdapterError),
            Effect.ensuring(teardownPreparedTunnel),
          );

        const result: RuntimeAdapterLaunchResult = {
          adapter: "paired-node",
          resourceId,
          reference: launched.reference,
          status: launched.status,
          endpoint,
          ...(launched.controlScope === undefined ? {} : { controlScope: launched.controlScope }),
        };

        return yield* Effect.gen(function* () {
          yield* reportStartedLaunch(hooks, identity).pipe(
            Effect.catch((error) =>
              failLaunch({
                blueprint: input.blueprint,
                identity,
                runtime: "running",
                error,
                cleanup,
              }),
            ),
          );
          if (launched.status === "ready") {
            return yield* completeReadyLaunch({
              blueprint: input.blueprint,
              identity,
              hooks,
              steps: Effect.succeed(result),
              cleanup,
            });
          }
          return result;
        }).pipe(
          Effect.onError((cause) =>
            Cause.hasFails(cause)
              ? Effect.void
              : abandonLaunch({
                  blueprint: input.blueprint,
                  identity,
                  runtime: "running",
                  cleanup,
                }),
          ),
        );
      }),

      ...buildPairedNodeLifecycleOps(lifecycleDeps, boundOwnerUserId),
    });

    const defaultAdapter = buildAdapter();

    return PairedNodeRuntimeAdapter.of({
      adapter: defaultAdapter,
      forOwner: (ownerUserId) => buildAdapter(ownerUserId),

      openControlChannel: (input) =>
        Effect.gen(function* () {
          const organizationId =
            input.organizationId ??
            (yield* resolveOrgAccessForExistingWorkspace({
              nodeId: input.nodeId,
              ownerUserId: input.ownerUserId,
              runId: input.runId,
              resourceId: formatPairedNodeResourceId(input.nodeId, input.resourceId),
            }));
          yield* assertOwnedAndConnected(input.nodeId, input.ownerUserId, organizationId);
          const stream = yield* hub.openStream({
            nodeId: input.nodeId,
            ownerUserId: input.ownerUserId,
            ...(organizationId == null ? {} : { organizationId }),
            kind: "control",
            open: {
              resourceId: input.resourceId,
              runId: input.runId,
            },
          });
          return yield* nodeStreamToDuplex(stream);
        }),

      openForwardChannel: (input) =>
        Effect.gen(function* () {
          const organizationId =
            input.organizationId ??
            (yield* resolveOrgAccessForExistingWorkspace({
              nodeId: input.nodeId,
              ownerUserId: input.ownerUserId,
              resourceId: formatPairedNodeResourceId(input.nodeId, input.resourceId),
            }));
          yield* assertOwnedAndConnected(input.nodeId, input.ownerUserId, organizationId);
          const stream = yield* hub.openStream({
            nodeId: input.nodeId,
            ownerUserId: input.ownerUserId,
            ...(organizationId == null ? {} : { organizationId }),
            kind: "forward",
            open: {
              resourceId: input.resourceId,
              port: input.port,
              ...(input.host === undefined ? {} : { host: input.host }),
              protocol: input.protocol ?? "tcp",
            },
          });
          return yield* nodeStreamToDuplex(stream);
        }),
    } satisfies PairedNodeRuntimeAdapterService);
  });

export const make: Effect.Effect<
  PairedNodeRuntimeAdapter["Service"],
  never,
  NodePairingService | NodeWssClient
> = makeWith();

export const layerWith = (
  options: PairedNodeRuntimeAdapterOptions,
): Layer.Layer<PairedNodeRuntimeAdapter, never, NodePairingService | NodeWssClient> =>
  Layer.effect(PairedNodeRuntimeAdapter, makeWith(options));

export const layerNoDeps: Layer.Layer<
  PairedNodeRuntimeAdapter,
  never,
  NodePairingService | NodeWssClient
> = Layer.effect(PairedNodeRuntimeAdapter, make);

export const layer: Layer.Layer<
  PairedNodeRuntimeAdapter,
  never,
  NodePairingService | NodeWssClient
> = layerNoDeps;
