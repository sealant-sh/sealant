import type { ResourceLinkRepoService } from "@sealant/db";
import { Effect } from "effect";

import type { PairedNodeResourceTunnelLifecycle } from "../../paired-node/service.js";
import { pairedNodeLocalGatewayName } from "../local-gateway.js";
import type { PairedNodeResourceTunnelManagerService } from "./service.js";

/**
 * Production bridge between `PairedNodeRuntimeAdapter` and `PairedNodeResourceTunnelManager`:
 * - On `launch` / `recover`: checks `ResourceLinkRepo.linkOfRun(runId)` — if linked, prepares the
 *   server-side WireGuard gateway + WSS carrier + PC `resource-tunnel.configure` RPC and returns
 *   non-secret launch metadata for the paired node's `launch` RPC. If unlinked, returns `undefined`.
 * - On `stop` / failed launch: closes the tunnel via `manager.close(...)` (persisting
 *   `teardown_pending` when the PC is offline so teardown converges on reconnect).
 */
export const makePairedNodeResourceTunnelLifecycle = (input: {
  readonly links: Pick<ResourceLinkRepoService, "linkOfRun">;
  readonly manager: PairedNodeResourceTunnelManagerService;
}): PairedNodeResourceTunnelLifecycle => ({
  prepareForLaunch: ({ runId, workspaceId, nodeId, ownerUserId }) =>
    Effect.gen(function* () {
      const link = yield* input.links.linkOfRun(runId).pipe(
        Effect.mapError(() => ({
          message: "Failed to check linked resources for paired-node workspace.",
        })),
      );
      if (link === undefined) {
        return undefined;
      }
      const prepared = yield* input.manager.prepare({
        runId,
        workspaceId: workspaceId ?? link.workspaceId,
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
    input.manager.close({ runId, nodeId, ownerUserId }).pipe(Effect.asVoid, Effect.ignore),
});
