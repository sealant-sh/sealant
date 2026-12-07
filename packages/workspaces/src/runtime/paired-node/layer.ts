import { Duration, Effect, Layer, Option, Result, Schema } from "effect";

import {
  NodeNotFoundError,
  NodeOfflineError,
  NodeOwnershipError,
  NodePairingService,
  NodeWssHub,
} from "../../nodes/index.js";
import type { RuntimeLaunchIdentity } from "../launch-retention.js";
import {
  parseRuntimeAdapterInspectResult,
  parseRuntimeAdapterLaunchInput,
  parseRuntimeAdapterStopInput,
  parseRuntimeAdapterSupportInput,
  type RuntimeAdapter,
  type RuntimeAdapterLaunchInput,
  type RuntimeAdapterLaunchResult,
  type RuntimeAdapterRecoverInput,
  type RuntimeAdapterRecoverResult,
  type RuntimeAdapterStopInput,
  type RuntimeAdapterStopResult,
  type RuntimeAdapterSupport,
  type RuntimeAdapterSupportInput,
} from "../runtime-adapter.js";
import { adapterFail, runtimeAdapterError, type RuntimeAdapterError } from "../runtime-call.js";
import { nodeStreamToDuplex } from "./duplex.js";
import {
  formatPairedNodeEndpoint,
  formatPairedNodeResourceId,
  PairedNodeRuntimeAdapter,
  parsePairedNodeResourceId,
  type PairedNodeRuntimeAdapterService,
} from "./service.js";

const PAIRED_NODE_LAUNCH_TIMEOUT = Duration.minutes(5);
const PAIRED_NODE_LIFECYCLE_TIMEOUT = Duration.seconds(60);

const nodeLaunchRpcResultSchema = Schema.Struct({
  resourceId: Schema.NonEmptyString,
  reference: Schema.NonEmptyString,
  status: Schema.Literals(["pending", "running", "ready"]),
  controlScope: Schema.optionalKey(Schema.NonEmptyString),
});

const nodeStopRpcResultSchema = Schema.Struct({
  outcome: Schema.Literals(["stopped", "not-found"]),
});

const nodeRecoverRpcResultSchema = Schema.Union([
  Schema.Struct({ outcome: Schema.Literals(["restarted", "running", "missing"]) }),
  Schema.Struct({
    outcome: Schema.Literals(["unsupported", "nothing-to-save"]),
    detail: Schema.NonEmptyString,
  }),
]);

const nodeLocateRpcResultSchema = Schema.NullOr(
  Schema.Struct({
    resourceId: Schema.NonEmptyString,
    reference: Schema.NonEmptyString,
    controlScope: Schema.optionalKey(Schema.NonEmptyString),
  }),
);

const decodeLaunchRpcResult = Schema.decodeUnknownOption(nodeLaunchRpcResultSchema);
const decodeStopRpcResult = Schema.decodeUnknownOption(nodeStopRpcResultSchema);
const decodeRecoverRpcResult = Schema.decodeUnknownOption(nodeRecoverRpcResultSchema);
const decodeLocateRpcResult = Schema.decodeUnknownOption(nodeLocateRpcResultSchema);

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
      message: `PairedNodeRuntimeAdapter handles 'paired-node' workspaces, not '${family}'.`,
    };
  }
  if (blueprint.runtime.nodeId === undefined || blueprint.runtime.nodeId.trim().length === 0) {
    return {
      supported: false,
      reason: "unsupported-runtime",
      message: "Paired node workspaces require runtime.nodeId naming the target compute node.",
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

export const make: Effect.Effect<
  PairedNodeRuntimeAdapter["Service"],
  never,
  NodePairingService | NodeWssHub
> = Effect.gen(function* () {
  const pairing = yield* NodePairingService;
  const hub = yield* NodeWssHub;

  // Remembers which node launched each runId so `locate({ runId })` can target it directly.
  const runNodes = new Map<string, { readonly nodeId: string; readonly ownerUserId: string }>();

  const assertOwnedAndConnected = (nodeId: string, ownerUserId: string) =>
    Effect.gen(function* () {
      const asserted = yield* Effect.result(pairing.assertNodeOwner({ nodeId, ownerUserId }));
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
      const live = yield* hub.connectionInfo(nodeId);
      if (live === undefined) {
        return yield* new NodeOfflineError({
          nodeId,
          message: `Compute node '${nodeId}' is offline.`,
        });
      }
      if (live.ownerUserId !== ownerUserId) {
        return yield* new NodeOwnershipError({
          nodeId,
          message: `Compute node '${nodeId}' does not belong to the acting owner.`,
        });
      }
      return live;
    });

  const resolveOwnerForNode = (
    nodeId: string,
    boundOwnerUserId: string | undefined,
  ): Effect.Effect<string, RuntimeAdapterError> =>
    Effect.gen(function* () {
      if (boundOwnerUserId !== undefined) {
        yield* assertOwnedAndConnected(nodeId, boundOwnerUserId).pipe(
          Effect.mapError(runtimeAdapterError),
        );
        return boundOwnerUserId;
      }
      const live = yield* hub.connectionInfo(nodeId);
      if (live === undefined) {
        return yield* adapterFail(
          new NodeOfflineError({ nodeId, message: `Compute node '${nodeId}' is offline.` }),
        );
      }
      // Verify the node is still unrevoked in storage before sending any lifecycle RPC.
      yield* assertOwnedAndConnected(nodeId, live.ownerUserId).pipe(
        Effect.mapError(runtimeAdapterError),
      );
      return live.ownerUserId;
    });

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
            message: "Paired node launch requires an authenticated acting owner.",
          }),
        );
      }
      const live = yield* assertOwnedAndConnected(nodeId, ownerUserId).pipe(
        Effect.mapError(runtimeAdapterError),
      );

      // Fail closed (`unsupported-runtime`) when `host-vm` is explicitly requested or VM isolation
      // is required and the paired node does not advertise `host-vm` capability.
      const requestedLocalRuntime =
        input.blueprint.runtime.nodeRuntime ??
        (input.blueprint.networkPolicy?.requireVmIsolation === true ? "host-vm" : undefined);
      const advertisedRuntimes = live.capabilities?.runtimes ?? [];

      if (requestedLocalRuntime === "host-vm" && !advertisedRuntimes.includes("host-vm")) {
        return yield* adapterFail(
          codedError(
            "unsupported-runtime",
            `Paired node '${nodeId}' does not support the 'host-vm' runtime.`,
          ),
        );
      }
      if (
        requestedLocalRuntime === "docker" &&
        live.capabilities !== null &&
        !advertisedRuntimes.includes("docker")
      ) {
        return yield* adapterFail(
          codedError(
            "unsupported-runtime",
            `Paired node '${nodeId}' does not support the 'docker' runtime.`,
          ),
        );
      }

      const resolvedLocalRuntime =
        requestedLocalRuntime ??
        (advertisedRuntimes.includes("docker") ? "docker" : (advertisedRuntimes[0] ?? "docker"));

      const rpcAnswer = yield* hub
        .callRpc({
          nodeId,
          ownerUserId,
          timeout: PAIRED_NODE_LAUNCH_TIMEOUT,
          request: {
            method: "launch",
            params: {
              runtime: resolvedLocalRuntime,
              publication: input.publication,
              blueprint: input.blueprint,
              ...(input.runId === undefined ? {} : { runId: input.runId }),
              ...(input.launchId === undefined ? {} : { launchId: input.launchId }),
              ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
              ...(input.workspaceCloneAuth === undefined
                ? {}
                : { workspaceCloneAuth: input.workspaceCloneAuth }),
              ...(input.credentialEnv === undefined ? {} : { credentialEnv: input.credentialEnv }),
              ...(input.credentialFiles === undefined
                ? {}
                : { credentialFiles: input.credentialFiles }),
              ...(input.platformEnv === undefined ? {} : { platformEnv: input.platformEnv }),
              ...(input.secretEnv === undefined ? {} : { secretEnv: input.secretEnv }),
              ...(input.binds === undefined ? {} : { binds: input.binds }),
              ...(input.telemetry === undefined ? {} : { telemetry: input.telemetry }),
            },
          },
        })
        .pipe(Effect.mapError(runtimeAdapterError));

      const decoded = decodeLaunchRpcResult(rpcAnswer);
      if (Option.isNone(decoded)) {
        return yield* adapterFail("Paired node returned a malformed launch response.");
      }
      const launched = decoded.value;
      const resourceId = formatPairedNodeResourceId(nodeId, launched.resourceId);
      const endpoint = formatPairedNodeEndpoint(nodeId, launched.resourceId);
      if (input.runId !== undefined) {
        runNodes.set(input.runId, { nodeId, ownerUserId });
      }

      const identity: RuntimeLaunchIdentity = {
        adapter: "paired-node",
        resourceId,
        reference: launched.reference,
        endpoint,
        ...(launched.controlScope === undefined ? {} : { controlScope: launched.controlScope }),
      };
      if (hooks?.onStarted !== undefined) {
        yield* hooks.onStarted(identity).pipe(Effect.mapError(runtimeAdapterError));
      }
      if (launched.status === "ready" && hooks?.onReady !== undefined) {
        yield* hooks.onReady(identity).pipe(Effect.mapError(runtimeAdapterError));
      }

      return {
        adapter: "paired-node",
        resourceId,
        reference: launched.reference,
        status: launched.status,
        endpoint,
        ...(launched.controlScope === undefined ? {} : { controlScope: launched.controlScope }),
      } satisfies RuntimeAdapterLaunchResult;
    }),

    stop: Effect.fn("sealant.node.stop_workspace")(function* (rawInput: RuntimeAdapterStopInput) {
      const input = yield* Effect.try({
        try: () => parseRuntimeAdapterStopInput(rawInput),
        catch: runtimeAdapterError,
      });
      const parsed = parsePairedNodeResourceId(input.resourceId);
      if (parsed === undefined) {
        return yield* adapterFail(
          `Invalid paired-node resourceId '${input.resourceId}': expected 'paired:<nodeId>:<resourceId>'.`,
        );
      }
      const ownerUserId = yield* resolveOwnerForNode(parsed.nodeId, boundOwnerUserId);
      const rpcAnswer = yield* hub
        .callRpc({
          nodeId: parsed.nodeId,
          ownerUserId,
          timeout: PAIRED_NODE_LIFECYCLE_TIMEOUT,
          request: {
            method: "stop",
            params: {
              resourceId: parsed.localResourceId,
              ...(input.reference === undefined ? {} : { reference: input.reference }),
              ...(input.fence === undefined ? {} : { fence: input.fence }),
              ...(input.phase === undefined ? {} : { phase: input.phase }),
            },
          },
        })
        .pipe(Effect.mapError(runtimeAdapterError));

      const decoded = decodeStopRpcResult(rpcAnswer);
      if (Option.isNone(decoded)) {
        return yield* adapterFail("Paired node returned a malformed stop response.");
      }
      return {
        adapter: "paired-node",
        resourceId: input.resourceId,
        outcome: decoded.value.outcome,
      } satisfies RuntimeAdapterStopResult;
    }),

    inspect: Effect.fn("sealant.node.inspect_workspace")(function* (input) {
      const parsed = parsePairedNodeResourceId(input.resourceId);
      if (parsed === undefined) {
        return yield* adapterFail(
          `Invalid paired-node resourceId '${input.resourceId}': expected 'paired:<nodeId>:<resourceId>'.`,
        );
      }
      const ownerUserId = yield* resolveOwnerForNode(parsed.nodeId, boundOwnerUserId);
      const rpcAnswer = yield* hub
        .callRpc({
          nodeId: parsed.nodeId,
          ownerUserId,
          timeout: PAIRED_NODE_LIFECYCLE_TIMEOUT,
          request: {
            method: "inspect",
            params: { resourceId: parsed.localResourceId },
          },
        })
        .pipe(Effect.mapError(runtimeAdapterError));

      return yield* Effect.try({
        try: () => parseRuntimeAdapterInspectResult(rpcAnswer),
        catch: runtimeAdapterError,
      });
    }),

    recover: Effect.fn("sealant.node.recover_workspace")(function* (
      input: RuntimeAdapterRecoverInput,
    ) {
      const parsed = parsePairedNodeResourceId(input.resourceId);
      if (parsed === undefined) {
        return yield* adapterFail(
          `Invalid paired-node resourceId '${input.resourceId}': expected 'paired:<nodeId>:<resourceId>'.`,
        );
      }
      const ownerUserId = yield* resolveOwnerForNode(parsed.nodeId, boundOwnerUserId);
      const rpcAnswer = yield* hub
        .callRpc({
          nodeId: parsed.nodeId,
          ownerUserId,
          timeout: PAIRED_NODE_LIFECYCLE_TIMEOUT,
          request: {
            method: "recover",
            params: {
              resourceId: parsed.localResourceId,
              ...(input.reference === undefined ? {} : { reference: input.reference }),
              ...(input.runId === undefined ? {} : { runId: input.runId }),
              ...(input.secretEnv === undefined ? {} : { secretEnv: input.secretEnv }),
              ...(input.daemonRecoveryBoot === undefined
                ? {}
                : { daemonRecoveryBoot: input.daemonRecoveryBoot }),
            },
          },
        })
        .pipe(Effect.mapError(runtimeAdapterError));

      const decoded = decodeRecoverRpcResult(rpcAnswer);
      if (Option.isNone(decoded)) {
        return yield* adapterFail("Paired node returned a malformed recover response.");
      }
      return decoded.value satisfies RuntimeAdapterRecoverResult;
    }),

    locate: Effect.fn("sealant.node.locate_workspace")(function* (input) {
      const tracked = runNodes.get(input.runId);
      const candidateNodes: Array<{ readonly nodeId: string; readonly ownerUserId: string }> = [];

      if (tracked !== undefined) {
        if (boundOwnerUserId !== undefined && tracked.ownerUserId !== boundOwnerUserId) {
          return undefined;
        }
        candidateNodes.push(tracked);
      } else if (boundOwnerUserId !== undefined) {
        const owned = yield* pairing
          .listNodes(boundOwnerUserId)
          .pipe(Effect.mapError(runtimeAdapterError));
        for (const node of owned) {
          if (node.revokedAt === null && (yield* hub.isConnected(node.id))) {
            candidateNodes.push({ nodeId: node.id, ownerUserId: boundOwnerUserId });
          }
        }
      }

      for (const candidate of candidateNodes) {
        const rpcAnswer = yield* hub
          .callRpc({
            nodeId: candidate.nodeId,
            ownerUserId: candidate.ownerUserId,
            timeout: PAIRED_NODE_LIFECYCLE_TIMEOUT,
            request: { method: "locate", params: { runId: input.runId } },
          })
          .pipe(Effect.mapError(runtimeAdapterError));

        const decoded = decodeLocateRpcResult(rpcAnswer);
        if (Option.isNone(decoded)) {
          return yield* adapterFail("Paired node returned a malformed locate response.");
        }
        const found = decoded.value;
        if (found !== null) {
          return {
            adapter: "paired-node",
            resourceId: formatPairedNodeResourceId(candidate.nodeId, found.resourceId),
            reference: found.reference,
            endpoint: formatPairedNodeEndpoint(candidate.nodeId, found.resourceId),
            ...(found.controlScope === undefined ? {} : { controlScope: found.controlScope }),
          } satisfies RuntimeLaunchIdentity;
        }
      }
      return undefined;
    }),

    watchExits: (watchInput) => {
      const allowed =
        watchInput.resourceIds === undefined ? undefined : new Set(watchInput.resourceIds);
      const reported = new Set<string>();
      return hub.subscribeEvents((envelope) =>
        Effect.sync(() => {
          if (boundOwnerUserId !== undefined && envelope.ownerUserId !== boundOwnerUserId) return;
          if (envelope.event.type !== "runtime-exit") return;
          const resourceId = formatPairedNodeResourceId(envelope.nodeId, envelope.event.resourceId);
          if (allowed !== undefined && !allowed.has(resourceId)) return;
          if (reported.has(resourceId)) return;
          reported.add(resourceId);
          watchInput.onExit({
            resourceId,
            result:
              envelope.event.state === "missing"
                ? {
                    state: "missing",
                    ...(envelope.event.detail === undefined
                      ? {}
                      : { detail: envelope.event.detail }),
                  }
                : {
                    state: "exited",
                    ...(envelope.event.exitCode === undefined
                      ? {}
                      : { exitCode: envelope.event.exitCode }),
                    ...(envelope.event.detail === undefined
                      ? {}
                      : { detail: envelope.event.detail }),
                  },
          });
        }),
      );
    },
  });

  const defaultAdapter = buildAdapter();

  return PairedNodeRuntimeAdapter.of({
    adapter: defaultAdapter,
    forOwner: (ownerUserId) => buildAdapter(ownerUserId),

    openControlChannel: (input) =>
      Effect.gen(function* () {
        yield* assertOwnedAndConnected(input.nodeId, input.ownerUserId);
        const stream = yield* hub.openStream({
          nodeId: input.nodeId,
          ownerUserId: input.ownerUserId,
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
        yield* assertOwnedAndConnected(input.nodeId, input.ownerUserId);
        const stream = yield* hub.openStream({
          nodeId: input.nodeId,
          ownerUserId: input.ownerUserId,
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

export const layerNoDeps: Layer.Layer<
  PairedNodeRuntimeAdapter,
  never,
  NodePairingService | NodeWssHub
> = Layer.effect(PairedNodeRuntimeAdapter, make);

export const layer: Layer.Layer<PairedNodeRuntimeAdapter, never, NodePairingService | NodeWssHub> =
  layerNoDeps;
