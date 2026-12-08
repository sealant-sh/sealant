import type { ComputeNodeTunnelsRepoService, ResourceLinkRepoService } from "@sealant/db";
import { Effect } from "effect";

import type { PairedNodeResourceTunnelLifecycle } from "../../paired-node/service.js";
import { pairedNodeLocalGatewayName } from "../local-gateway.js";
import type { PairedNodeResourceTunnelManagerService } from "./service.js";

/**
 * Production bridge between `PairedNodeRuntimeAdapter` and `PairedNodeResourceTunnelManager`:
 * - On `launch` / `recover`: checks `ResourceLinkRepo.linkOfRun(runId)` — if linked, prepares the
 *   server-side WireGuard gateway + WSS carrier + PC `resource-tunnel.configure` RPC and returns
 *   non-secret launch metadata for the paired node's `launch` RPC. If unlinked, returns `undefined`.
 * - On `stop` / failed launch: persists durable `teardown_pending` via `manager.close(...)`,
 *   propagating any failure to record durable teardown intent instead of silently swallowing it.
 */
export const makePairedNodeResourceTunnelLifecycle = (input: {
  readonly links: Pick<ResourceLinkRepoService, "linkOfRun">;
  readonly manager: PairedNodeResourceTunnelManagerService;
  readonly tunnelsRepo?: Pick<ComputeNodeTunnelsRepoService, "getByRunId">;
}): PairedNodeResourceTunnelLifecycle => {
  const hasExistingTunnel = (runId: string) =>
    input.tunnelsRepo === undefined
      ? Effect.succeed(false)
      : input.tunnelsRepo.getByRunId(runId).pipe(
          Effect.map((row) => row !== undefined && row.state !== "closed"),
          Effect.mapError(() => ({
            message: "Failed to check existing resource tunnel for paired-node workspace.",
          })),
        );

  return {
    checkPrerequisites: ({ runId }) =>
      Effect.gen(function* () {
        const link = yield* input.links.linkOfRun(runId).pipe(
          Effect.mapError(() => ({
            message: "Failed to check linked resources for paired-node workspace.",
          })),
        );
        const needsTunnel = link !== undefined || (yield* hasExistingTunnel(runId));
        if (!needsTunnel) {
          return;
        }
        if (input.manager.gatewayAvailable === false) {
          return yield* Effect.fail({
            message:
              "Paired-node workspace has linked resources, but no server-side WireGuard gateway host is configured.",
          });
        }
      }),

    prepareForLaunch: ({ runId, workspaceId, nodeId, ownerUserId, expectResources }) =>
      Effect.gen(function* () {
        const link = yield* input.links.linkOfRun(runId).pipe(
          Effect.mapError(() => ({
            message: "Failed to check linked resources for paired-node workspace.",
          })),
        );
        const existing = yield* hasExistingTunnel(runId);
        // Only treat default `expectResources: true` (when no link exists yet) as requiring a
        // tunnel when a gateway is configured, so installs without a paired-node gateway keep
        // launching ordinary unlinked paired-node workspaces cleanly.
        const needsTunnel =
          link !== undefined ||
          existing ||
          (expectResources === true && input.manager.gatewayAvailable !== false);
        if (!needsTunnel) {
          return undefined;
        }
        if (input.manager.gatewayAvailable === false) {
          return yield* Effect.fail({
            message:
              "Paired-node workspace has linked resources, but no server-side WireGuard gateway host is configured.",
          });
        }
        const resolvedWorkspaceId = workspaceId ?? link?.workspaceId;
        const prepared = yield* input.manager.prepare({
          runId,
          ...(resolvedWorkspaceId === undefined ? {} : { workspaceId: resolvedWorkspaceId }),
          nodeId,
          ownerUserId,
        });
        return {
          streamId: prepared.status.streamId,
          keyGeneration: prepared.status.keyGeneration,
          tunnelCidr: prepared.status.tunnelCidr,
          gatewayIp: prepared.status.gatewayIp,
          clientIp: prepared.status.clientIp,
          dnsIp: prepared.status.dnsIp,
          mtu: prepared.status.mtu,
          reachSubnet: prepared.status.reachSubnet,
          aliases: prepared.status.aliases,
          gatewayContainerName: pairedNodeLocalGatewayName(nodeId, runId),
        };
      }),

    teardownForStop: ({ runId, nodeId, ownerUserId }) =>
      input.manager.close({ runId, nodeId, ownerUserId }).pipe(
        Effect.asVoid,
        Effect.mapError((error) => ({ message: error.message })),
      ),
  };
};

/**
 * Fail-closed resource tunnel lifecycle installed on workers when paired-node bridge is enabled
 * without tunnel custody (`SEALANT_CREDENTIALS_KEY`):
 * - Unlinked paired-node runs proceed normally (`prepareForLaunch` returns `undefined`).
 * - Linked paired-node runs (or runs with an existing non-closed tunnel) fail closed so a linked
 *   workspace can NEVER launch without its tunnel.
 * - `teardownForStop` fails closed if a non-closed tunnel row exists for the run.
 */
export const makeUnavailableResourceTunnelLifecycle = (input: {
  readonly links: Pick<ResourceLinkRepoService, "linkOfRun">;
  readonly tunnelsRepo: Pick<ComputeNodeTunnelsRepoService, "getByRunId">;
}): PairedNodeResourceTunnelLifecycle => {
  const hasExistingTunnel = (runId: string) =>
    input.tunnelsRepo.getByRunId(runId).pipe(
      Effect.map((row) => row !== undefined && row.state !== "closed"),
      Effect.mapError(() => ({
        message: "Failed to check existing resource tunnel for paired-node workspace.",
      })),
    );

  return {
    checkPrerequisites: ({ runId }) =>
      Effect.gen(function* () {
        const link = yield* input.links.linkOfRun(runId).pipe(
          Effect.mapError(() => ({
            message: "Failed to check linked resources for paired-node workspace.",
          })),
        );
        if (link === undefined && !(yield* hasExistingTunnel(runId))) {
          return;
        }
        return yield* Effect.fail({
          message:
            "Paired-node workspace has linked resources, but tunnel key custody (SEALANT_CREDENTIALS_KEY) or gateway host is not configured.",
        });
      }),

    prepareForLaunch: ({ runId }) =>
      Effect.gen(function* () {
        const link = yield* input.links.linkOfRun(runId).pipe(
          Effect.mapError(() => ({
            message: "Failed to check linked resources for paired-node workspace.",
          })),
        );
        if (link === undefined && !(yield* hasExistingTunnel(runId))) {
          return undefined;
        }
        return yield* Effect.fail({
          message:
            "Paired-node workspace has linked resources, but tunnel key custody (SEALANT_CREDENTIALS_KEY) or gateway host is not configured.",
        });
      }),

    teardownForStop: ({ runId }) =>
      Effect.gen(function* () {
        const existing = yield* input.tunnelsRepo.getByRunId(runId).pipe(
          Effect.mapError(() => ({
            message: "Failed to verify resource tunnel state during paired-node stop.",
          })),
        );
        if (existing === undefined || existing.state === "closed") {
          return;
        }
        return yield* Effect.fail({
          message:
            "Cannot tear down active paired-node resource tunnel because tunnel key custody (SEALANT_CREDENTIALS_KEY) is not configured.",
        });
      }),
  };
};
