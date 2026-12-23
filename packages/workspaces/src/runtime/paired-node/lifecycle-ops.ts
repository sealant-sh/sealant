import { Duration, Effect, Option, Result, Schema } from "effect";

import {
  NodeOwnershipError,
  type NodePairingService,
  type NodeWssClientService,
} from "../../nodes/index.js";
import type { RuntimeLaunchIdentity } from "../launch-retention.js";
import {
  parseRuntimeAdapterInspectResult,
  parseRuntimeAdapterStopInput,
  runtimeAdapterInspectInputSchema,
  type RuntimeAdapter,
  type RuntimeAdapterRecoverResult,
  type RuntimeAdapterStopInput,
  type RuntimeAdapterStopResult,
} from "../runtime-adapter.js";
import { adapterFail, type RuntimeAdapterError, runtimeAdapterError } from "../runtime-call.js";
import {
  formatPairedNodeEndpoint,
  formatPairedNodeResourceId,
  parsePairedNodeResourceId,
  type PairedNodeOwnerResolver,
  type PairedNodeResourceTunnelLifecycle,
} from "./service.js";

const PAIRED_NODE_LAUNCH_TIMEOUT = Duration.minutes(5);
const PAIRED_NODE_LIFECYCLE_TIMEOUT = Duration.seconds(60);
const MAX_WATCH_REPORTED_ENTRIES = 4096;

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

const decodeStopRpcResult = Schema.decodeUnknownOption(nodeStopRpcResultSchema);
const decodeRecoverRpcResult = Schema.decodeUnknownOption(nodeRecoverRpcResultSchema);
const decodeLocateRpcResult = Schema.decodeUnknownOption(nodeLocateRpcResultSchema);

export interface PairedNodeLifecycleOpsDeps {
  readonly pairing: NodePairingService["Service"];
  readonly hub: NodeWssClientService;
  readonly ownerResolver: PairedNodeOwnerResolver | undefined;
  readonly resourceTunnel: PairedNodeResourceTunnelLifecycle | undefined;
  readonly runIdByResourceId: Map<string, string>;
  readonly resolveRunIdForResource: (
    resourceId: string,
  ) => Effect.Effect<string | undefined, RuntimeAdapterError>;
  readonly assertOwnedAndConnected: (
    nodeId: string,
    ownerUserId: string,
    organizationId?: string | null,
  ) => Effect.Effect<unknown, Error>;
  readonly resolveOwnedOwner: (input: {
    readonly nodeId: string;
    readonly boundOwnerUserId?: string;
    readonly explicitOwnerUserId?: string;
    readonly runId?: string;
    readonly resourceId?: string;
  }) => Effect.Effect<
    { readonly ownerUserId: string; readonly organizationId: string | undefined },
    RuntimeAdapterError
  >;
  readonly resolveAuthorizedOwner: (input: {
    readonly nodeId: string;
    readonly boundOwnerUserId?: string;
    readonly explicitOwnerUserId?: string;
    readonly runId?: string;
    readonly resourceId?: string;
  }) => Effect.Effect<
    { readonly ownerUserId: string; readonly organizationId: string | undefined },
    RuntimeAdapterError
  >;
}

/**
 * Builds the `stop`, `inspect`, `recover`, `locate`, and `watchExits` methods of
 * `PairedNodeRuntimeAdapter` so `layer.ts`'s `makeWith` remains compact (Effect A28).
 */
export const buildPairedNodeLifecycleOps = (
  deps: PairedNodeLifecycleOpsDeps,
  boundOwnerUserId?: string,
): Pick<RuntimeAdapter, "stop" | "inspect" | "recover" | "locate" | "watchExits"> => ({
  stop: Effect.fn("sealant.node.stop_workspace")(function* (rawInput: RuntimeAdapterStopInput) {
    const input = yield* Effect.try({
      try: () => parseRuntimeAdapterStopInput(rawInput),
      catch: runtimeAdapterError,
    });
    const parsed = parsePairedNodeResourceId(input.resourceId);
    if (parsed === undefined) {
      return {
        adapter: "paired-node",
        resourceId: input.resourceId,
        outcome: "not-found",
      } satisfies RuntimeAdapterStopResult;
    }
    const { ownerUserId, organizationId } = yield* deps.resolveOwnedOwner({
      nodeId: parsed.nodeId,
      ...(boundOwnerUserId === undefined ? {} : { boundOwnerUserId }),
      ...(input.ownerUserId === undefined ? {} : { explicitOwnerUserId: input.ownerUserId }),
      resourceId: input.resourceId,
    });
    const resolvedRunId =
      deps.resourceTunnel === undefined
        ? undefined
        : yield* deps.resolveRunIdForResource(input.resourceId);

    const teardownTunnel: Effect.Effect<void, RuntimeAdapterError> =
      deps.resourceTunnel === undefined || resolvedRunId === undefined
        ? Effect.void
        : deps.resourceTunnel
            .teardownForStop({
              runId: resolvedRunId,
              nodeId: parsed.nodeId,
              ownerUserId,
            })
            .pipe(Effect.mapError((error) => runtimeAdapterError(new Error(error.message))));

    const stopOutcome = yield* Effect.result(
      Effect.gen(function* () {
        yield* deps
          .assertOwnedAndConnected(parsed.nodeId, ownerUserId, organizationId)
          .pipe(Effect.mapError(runtimeAdapterError));
        const rpcAnswer = yield* deps.hub
          .callRpc({
            nodeId: parsed.nodeId,
            ownerUserId,
            ...(organizationId === undefined ? {} : { organizationId }),
            timeout: PAIRED_NODE_LIFECYCLE_TIMEOUT,
            request: {
              method: "stop",
              params: {
                resourceId: parsed.localResourceId,
                ...(input.fence === undefined ? {} : { fence: input.fence }),
                ...(input.phase === undefined ? {} : { phase: input.phase }),
              },
            },
          })
          .pipe(Effect.mapError(runtimeAdapterError));

        const parsedStop = decodeStopRpcResult(rpcAnswer);
        if (Option.isNone(parsedStop)) {
          return yield* adapterFail("Paired node returned a malformed stop response.");
        }
        return parsedStop.value;
      }),
    );

    // Always record durable teardown intent before returning — even when the paired PC is offline.
    // Never report stop success if durable `teardown_pending` persistence fails.
    const teardownOutcome = yield* Effect.result(teardownTunnel);
    if (Result.isFailure(teardownOutcome)) {
      return yield* teardownOutcome.failure;
    }
    if (Result.isFailure(stopOutcome)) {
      return yield* stopOutcome.failure;
    }

    deps.runIdByResourceId.delete(input.resourceId);
    return {
      adapter: "paired-node",
      resourceId: input.resourceId,
      outcome: stopOutcome.success.outcome,
    } satisfies RuntimeAdapterStopResult;
  }),

  inspect: Effect.fn("sealant.node.inspect_workspace")(function* (rawInput) {
    const input = yield* Effect.try({
      try: () => Schema.decodeUnknownSync(runtimeAdapterInspectInputSchema)(rawInput),
      catch: runtimeAdapterError,
    });
    const parsed = parsePairedNodeResourceId(input.resourceId);
    if (parsed === undefined) {
      return { state: "missing", detail: "Unrecognized paired-node resource id." } as const;
    }
    const { ownerUserId, organizationId } = yield* deps.resolveAuthorizedOwner({
      nodeId: parsed.nodeId,
      ...(boundOwnerUserId === undefined ? {} : { boundOwnerUserId }),
      ...(input.ownerUserId === undefined ? {} : { explicitOwnerUserId: input.ownerUserId }),
      resourceId: input.resourceId,
    });
    const rpcAnswer = yield* deps.hub
      .callRpc({
        nodeId: parsed.nodeId,
        ownerUserId,
        ...(organizationId === undefined ? {} : { organizationId }),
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

  recover: Effect.fn("sealant.node.recover_workspace")(function* (input) {
    const parsed = parsePairedNodeResourceId(input.resourceId);
    if (parsed === undefined) {
      return { outcome: "missing" } satisfies RuntimeAdapterRecoverResult;
    }
    const { ownerUserId, organizationId } = yield* deps.resolveAuthorizedOwner({
      nodeId: parsed.nodeId,
      ...(boundOwnerUserId === undefined ? {} : { boundOwnerUserId }),
      ...(input.ownerUserId === undefined ? {} : { explicitOwnerUserId: input.ownerUserId }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      resourceId: input.resourceId,
    });
    const resolvedRunId =
      input.runId ??
      (deps.resourceTunnel === undefined
        ? undefined
        : yield* deps.resolveRunIdForResource(input.resourceId));
    // Verify linked-run tunnel prerequisites (custody + gateway host) BEFORE issuing the
    // restart-capable `recover` RPC so a worker missing custody never restarts a linked workspace.
    if (deps.resourceTunnel?.checkPrerequisites !== undefined && resolvedRunId !== undefined) {
      yield* deps.resourceTunnel
        .checkPrerequisites({
          runId: resolvedRunId,
          nodeId: parsed.nodeId,
          ownerUserId,
        })
        .pipe(Effect.mapError((error) => runtimeAdapterError(new Error(error.message))));
    }
    const rpcAnswer = yield* deps.hub
      .callRpc({
        nodeId: parsed.nodeId,
        ownerUserId,
        ...(organizationId === undefined ? {} : { organizationId }),
        timeout: PAIRED_NODE_LAUNCH_TIMEOUT,
        request: {
          method: "recover",
          params: {
            resourceId: parsed.localResourceId,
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
    if (deps.resourceTunnel !== undefined && resolvedRunId !== undefined) {
      if (decoded.value.outcome === "restarted" || decoded.value.outcome === "running") {
        yield* deps.resourceTunnel
          .prepareForLaunch({
            runId: resolvedRunId,
            nodeId: parsed.nodeId,
            ownerUserId,
          })
          .pipe(Effect.mapError((error) => runtimeAdapterError(new Error(error.message))));
      } else if (decoded.value.outcome === "missing") {
        yield* deps.resourceTunnel
          .teardownForStop({
            runId: resolvedRunId,
            nodeId: parsed.nodeId,
            ownerUserId,
          })
          .pipe(Effect.mapError((error) => runtimeAdapterError(new Error(error.message))));
      }
    }
    return decoded.value satisfies RuntimeAdapterRecoverResult;
  }),

  locate: Effect.fn("sealant.node.locate_workspace")(function* (input) {
    const direct = boundOwnerUserId?.trim() || input.ownerUserId?.trim();
    const ownerUserId =
      direct !== undefined && direct.length > 0
        ? direct
        : deps.ownerResolver === undefined
          ? undefined
          : yield* deps.ownerResolver({ runId: input.runId });
    if (ownerUserId === undefined || ownerUserId.trim().length === 0) {
      return yield* adapterFail(
        new NodeOwnershipError({
          nodeId: "*",
          message: "Paired node locate requires an explicit or persisted workspace ownerUserId.",
        }),
      );
    }

    // Always revalidate active, unrevoked ownership directly from storage (no stale cache).
    const owned = yield* deps.pairing
      .listNodes(ownerUserId)
      .pipe(Effect.mapError(runtimeAdapterError));

    for (const node of owned) {
      if (node.revokedAt !== null) continue;
      if (!(yield* deps.hub.isConnected(node.id))) continue;
      const rpcAnswer = yield* deps.hub
        .callRpc({
          nodeId: node.id,
          ownerUserId,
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
          resourceId: formatPairedNodeResourceId(node.id, found.resourceId),
          reference: found.reference,
          endpoint: formatPairedNodeEndpoint(node.id, found.resourceId),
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
    const rememberReported = (resourceId: string) => {
      reported.add(resourceId);
      if (allowed === undefined && reported.size > MAX_WATCH_REPORTED_ENTRIES) {
        const oldest = reported.values().next().value;
        if (oldest !== undefined) reported.delete(oldest);
      }
    };
    return deps.hub.subscribeEvents((envelope) =>
      Effect.sync(() => {
        if (
          allowed === undefined &&
          boundOwnerUserId !== undefined &&
          envelope.ownerUserId !== boundOwnerUserId
        ) {
          return;
        }
        if (envelope.event.type !== "runtime-exit") return;
        const resourceId = formatPairedNodeResourceId(envelope.nodeId, envelope.event.resourceId);
        if (allowed !== undefined && !allowed.has(resourceId)) return;
        if (reported.has(resourceId)) return;
        rememberReported(resourceId);
        watchInput.onExit({
          resourceId,
          result:
            envelope.event.state === "missing"
              ? {
                  state: "missing",
                  ...(envelope.event.detail === undefined ? {} : { detail: envelope.event.detail }),
                }
              : {
                  state: "exited",
                  ...(envelope.event.exitCode === undefined
                    ? {}
                    : { exitCode: envelope.event.exitCode }),
                  ...(envelope.event.detail === undefined ? {} : { detail: envelope.event.detail }),
                },
        });
      }),
    );
  },
});
