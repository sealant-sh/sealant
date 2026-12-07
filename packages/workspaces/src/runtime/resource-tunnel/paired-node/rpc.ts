import { Duration, Effect, Option, Redacted, Schema } from "effect";

import {
  NodeOfflineError,
  NodeOwnershipError,
  nodeResourceTunnelConfigureAckSchema,
  nodeResourceTunnelTeardownAckSchema,
  type NodeResourceTunnelConfigureParams,
  type NodeWssClientService,
} from "../../../nodes/index.js";
import type { PairedNodeLocalGatewayConfig } from "../local-gateway.js";
import { PairedNodeResourceTunnelError } from "./service.js";

const CONFIGURE_RPC_TIMEOUT = Duration.seconds(15);
const TEARDOWN_RPC_TIMEOUT = Duration.seconds(10);

const decodeConfigureAck = Schema.decodeUnknownOption(nodeResourceTunnelConfigureAckSchema);
const decodeTeardownAck = Schema.decodeUnknownOption(nodeResourceTunnelTeardownAckSchema);

export const serializePeerConfigForRpc = (
  config: PairedNodeLocalGatewayConfig,
): NodeResourceTunnelConfigureParams => ({
  format: config.format,
  runId: config.runId,
  nodeId: config.nodeId,
  streamId: config.streamId,
  keyGeneration: config.keyGeneration,
  tunnelCidr: config.tunnelCidr,
  gatewayIp: config.gatewayIp,
  clientIp: config.clientIp,
  dnsIp: config.dnsIp,
  mtu: config.mtu,
  keepaliveSeconds: config.keepaliveSeconds,
  gatewayPublicKey: config.gatewayPublicKey,
  clientPublicKey: config.clientPublicKey,
  clientPrivateKey: Redacted.value(config.clientPrivateKey),
  reachSubnet: config.reachSubnet,
  allowedIps: [...config.allowedIps],
  aliases: [...config.aliases],
});

/**
 * Pushes `resource-tunnel.configure` to the paired node and validates the typed ack against
 * `(runId, streamId, keyGeneration)`. Never echoes raw node error text so `clientPrivateKey` can
 * never reflect into manager or HTTP error responses.
 */
export const pushConfigureTunnelRpc = (input: {
  readonly wssClient: NodeWssClientService;
  readonly ownerUserId: string;
  readonly peerConfig: PairedNodeLocalGatewayConfig;
}): Effect.Effect<void, PairedNodeResourceTunnelError> =>
  Effect.gen(function* () {
    const answer = yield* input.wssClient
      .callRpc({
        nodeId: input.peerConfig.nodeId,
        ownerUserId: input.ownerUserId,
        timeout: CONFIGURE_RPC_TIMEOUT,
        request: {
          method: "resource-tunnel.configure",
          params: serializePeerConfigForRpc(input.peerConfig),
        },
      })
      .pipe(
        Effect.mapError((error) => {
          if (error instanceof NodeOwnershipError) {
            return new PairedNodeResourceTunnelError({
              code: "unauthorized",
              message: "Compute node is not owned by the acting owner or is revoked.",
            });
          }
          if (error instanceof NodeOfflineError) {
            return new PairedNodeResourceTunnelError({
              code: "offline",
              message: "Compute node is offline.",
            });
          }
          // Fixed public message only: never forward free-text node diagnostics from configure RPCs.
          return new PairedNodeResourceTunnelError({
            code: "configure-failed",
            message: "Paired compute node failed to configure the resource tunnel.",
          });
        }),
      );

    const decoded = decodeConfigureAck(answer);
    if (
      Option.isNone(decoded) ||
      decoded.value.runId !== input.peerConfig.runId ||
      decoded.value.streamId !== input.peerConfig.streamId ||
      decoded.value.keyGeneration !== input.peerConfig.keyGeneration
    ) {
      return yield* new PairedNodeResourceTunnelError({
        code: "configure-failed",
        message:
          "Paired compute node returned an invalid resource tunnel configure acknowledgement.",
      });
    }
  });

/**
 * Pushes `resource-tunnel.teardown` to the paired node and returns `true` only when the node
 * returns a valid acknowledgement for the matching `(runId, streamId)`.
 */
export const pushTeardownTunnelRpc = (input: {
  readonly wssClient: NodeWssClientService;
  readonly ownerUserId: string;
  readonly nodeId: string;
  readonly runId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
}): Effect.Effect<boolean> =>
  input.wssClient
    .callRpc({
      nodeId: input.nodeId,
      ownerUserId: input.ownerUserId,
      timeout: TEARDOWN_RPC_TIMEOUT,
      request: {
        method: "resource-tunnel.teardown",
        params: {
          runId: input.runId,
          nodeId: input.nodeId,
          streamId: input.streamId,
          keyGeneration: input.keyGeneration,
        },
      },
    })
    .pipe(
      Effect.map((answer) => {
        const decoded = decodeTeardownAck(answer);
        return (
          Option.isSome(decoded) &&
          decoded.value.runId === input.runId &&
          decoded.value.streamId === input.streamId
        );
      }),
      Effect.catch(() => Effect.succeed(false)),
    );
