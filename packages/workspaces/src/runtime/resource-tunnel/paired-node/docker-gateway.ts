import { createHash } from "node:crypto";

import type { ResourceInstanceRepoService, ResourceLinkRepoService } from "@sealant/db";
import type { BoatExecutionTarget } from "@sealant/validators";
import { Effect, Layer } from "effect";

import {
  boatTunnelName,
  DockerBoatTunnel,
  type BoatTunnel,
} from "../../../resources/boat-tunnel.js";
import { reachNetworkName } from "../../../resources/docker-resource-argv.js";
import type {
  ResourceRuntime,
  ResourceSubnets,
} from "../../../resources/docker-resource-runtime.js";
import {
  validateGatewayRelayEndpoint,
  validateReachSubnet,
  validateResourceAliases,
} from "../network-policy.js";
import {
  PairedNodeGatewayController,
  PairedNodeResourceTunnelError,
  type PairedNodeGatewayControllerService,
} from "./service.js";

/** Dedicated UDP listen-port range for paired-node server gateways (disjoint from Boat 61000..61511). */
const PAIRED_NODE_GATEWAY_PORT_MIN = 61_512;
const PAIRED_NODE_GATEWAY_PORT_SPAN = 488;
const SANDBOX_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

const deterministicSandboxId = (seed: string): string => {
  const bytes = createHash("sha256").update(seed).digest();
  let suffix = "";
  for (let i = 0; i < 8; i += 1) {
    suffix += SANDBOX_ALPHABET[bytes[i]! % SANDBOX_ALPHABET.length]!;
  }
  return `bx_${suffix}`;
};

const deterministicUuid = (seed: string): string => {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const deterministicListenPort = (seed: string): number => {
  const digest = createHash("sha256").update(seed).digest();
  const offset = digest.readUInt32BE(0) % PAIRED_NODE_GATEWAY_PORT_SPAN;
  return PAIRED_NODE_GATEWAY_PORT_MIN + offset;
};

const pairedNodeBoatTarget = (input: {
  readonly runId: string;
  readonly nodeId: string;
  readonly workspaceId: string;
}): BoatExecutionTarget => ({
  deploymentId: "paired-node",
  workspaceId: input.workspaceId,
  runId: input.runId,
  runtimeInstanceId: input.runId,
  launchAttemptId: input.runId,
  sourceId: input.nodeId,
  sandboxId: deterministicSandboxId(`${input.nodeId}:${input.runId}`),
  diskLineage: input.runId,
  bootId: deterministicUuid(`paired-node-boot:${input.nodeId}:${input.runId}`),
  manifestDigest: createHash("sha256").update(`paired-node-manifest:${input.runId}`).digest("hex"),
});

export interface DockerPairedNodeGatewayOptions {
  readonly relayHost: string;
  readonly gatewayImage: string;
  readonly subnets: ResourceSubnets;
  readonly resources: Pick<ResourceRuntime, "attachExecutor" | "detachExecutor">;
  readonly links: ResourceLinkRepoService;
  readonly instances: ResourceInstanceRepoService;
  readonly dockerSocketPath?: string;
  readonly tunnel?: BoatTunnel;
}

/**
 * Production server-side WireGuard gateway controller for paired compute nodes:
 * reuses Boat's hardened `DockerBoatTunnel` (`gateway.py` + `dnsmasq` + RFC1918 `/27` reach
 * subnet) so paired nodes and Boat VMs share one audited server-side resource gateway.
 */
export const makeDockerPairedNodeGatewayController = (
  options: DockerPairedNodeGatewayOptions,
): PairedNodeGatewayControllerService => {
  const tunnel =
    options.tunnel ??
    new DockerBoatTunnel({
      gatewayImage: options.gatewayImage,
      subnets: options.subnets,
      resources: options.resources,
      publishHost: options.relayHost,
      ...(options.dockerSocketPath === undefined
        ? {}
        : { dockerSocketPath: options.dockerSocketPath }),
    });

  return {
    ensureGateway: (input) =>
      Effect.gen(function* () {
        const link = yield* options.links.linkOfRun(input.runId).pipe(
          Effect.mapError(
            () =>
              new PairedNodeResourceTunnelError({
                code: "gateway-failed",
                message: "Failed to read linked resources for paired-node workspace.",
              }),
          ),
        );
        const runningInstances =
          link === undefined
            ? []
            : (yield* options.instances.list(link.resourceDomainId, { archived: false }).pipe(
                Effect.mapError(
                  () =>
                    new PairedNodeResourceTunnelError({
                      code: "gateway-failed",
                      message: "Failed to list linked resource instances.",
                    }),
                ),
              )).filter((instance) => instance.desired === "running");

        const target = pairedNodeBoatTarget({
          runId: input.runId,
          nodeId: input.nodeId,
          workspaceId: link?.workspaceId ?? input.runId,
        });
        const ownerName = boatTunnelName(target);
        yield* Effect.tryPromise({
          try: () =>
            options.subnets.allocate({
              name: reachNetworkName(ownerName),
              kind: "reach",
              owner: ownerName,
            }),
          catch: () =>
            new PairedNodeResourceTunnelError({
              code: "gateway-failed",
              message: "Failed to allocate paired-node reach subnet.",
            }),
        });

        const listenPort = input.gateway?.port ?? deterministicListenPort(input.reservationId);
        const endpoint = yield* tunnel
          .ensure({
            target,
            privateKey: input.gatewayPrivateKey,
            peerKey: input.clientPublicKey,
            listenPort,
            link,
            instances: runningInstances,
          })
          .pipe(
            Effect.mapError(
              () =>
                new PairedNodeResourceTunnelError({
                  code: "gateway-failed",
                  message: "Failed to configure server-side WireGuard resource gateway.",
                }),
            ),
          );

        if (
          endpoint.publicKey !== input.gatewayPublicKey ||
          endpoint.peerKey !== input.clientPublicKey ||
          endpoint.listenPort !== listenPort
        ) {
          return yield* new PairedNodeResourceTunnelError({
            code: "gateway-failed",
            message: "Server-side WireGuard gateway identity did not match prepared keys.",
          });
        }

        const aliases =
          input.aliases ??
          runningInstances.map((instance) => instance.key).filter((alias) => alias.length > 0);
        const validatedAliases = yield* validateResourceAliases(aliases).pipe(
          Effect.mapError(
            (error) =>
              new PairedNodeResourceTunnelError({
                code: "invalid-policy",
                message: error.message,
              }),
          ),
        );
        const validatedSubnet = yield* validateReachSubnet(endpoint.reachSubnet).pipe(
          Effect.mapError(
            (error) =>
              new PairedNodeResourceTunnelError({
                code: "invalid-policy",
                message: error.message,
              }),
          ),
        );
        const gateway = yield* validateGatewayRelayEndpoint({
          host: options.relayHost,
          port: endpoint.listenPort,
        }).pipe(
          Effect.mapError(
            (error) =>
              new PairedNodeResourceTunnelError({
                code: "invalid-policy",
                message: error.message,
              }),
          ),
        );

        return {
          gateway,
          reachSubnet: validatedSubnet.cidr,
          aliases: validatedAliases,
        };
      }),

    removeGateway: (input) =>
      Effect.gen(function* () {
        const link = yield* options.links
          .linkOfRun(input.runId)
          .pipe(Effect.catch(() => Effect.succeed(undefined)));
        const target = pairedNodeBoatTarget({
          runId: input.runId,
          nodeId: input.nodeId,
          workspaceId: link?.workspaceId ?? input.runId,
        });
        yield* tunnel.remove(target).pipe(
          Effect.mapError(
            () =>
              new PairedNodeResourceTunnelError({
                code: "gateway-failed",
                message: "Failed to remove server-side WireGuard resource gateway.",
              }),
          ),
        );
      }),
  };
};

/**
 * Pass-through gateway controller for tests and single-process setups where the caller explicitly
 * supplies a gateway UDP endpoint and reach subnet (optionally hooking into a real test gateway).
 */
export const makePassthroughGatewayController = (hooks?: {
  readonly onEnsure?: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly keyGeneration: number;
    readonly gatewayPrivateKey: import("effect").Redacted.Redacted;
    readonly gatewayPublicKey: string;
    readonly clientPublicKey: string;
    readonly reachSubnet: string;
    readonly gateway: { readonly host: string; readonly port: number };
  }) => Effect.Effect<void, PairedNodeResourceTunnelError>;
  readonly onRemove?: (input: {
    readonly runId: string;
    readonly nodeId: string;
  }) => Effect.Effect<void, PairedNodeResourceTunnelError>;
}): PairedNodeGatewayControllerService => ({
  ensureGateway: (input) =>
    Effect.gen(function* () {
      if (input.reachSubnet === undefined || input.gateway === undefined) {
        return yield* new PairedNodeResourceTunnelError({
          code: "gateway-failed",
          message: "No server-side resource gateway host is configured for paired nodes.",
        });
      }
      const subnet = yield* validateReachSubnet(input.reachSubnet).pipe(
        Effect.mapError(
          (error) =>
            new PairedNodeResourceTunnelError({
              code: "invalid-policy",
              message: error.message,
            }),
        ),
      );
      const aliases = yield* validateResourceAliases(input.aliases ?? []).pipe(
        Effect.mapError(
          (error) =>
            new PairedNodeResourceTunnelError({
              code: "invalid-policy",
              message: error.message,
            }),
        ),
      );
      const gateway = yield* validateGatewayRelayEndpoint(input.gateway).pipe(
        Effect.mapError(
          (error) =>
            new PairedNodeResourceTunnelError({
              code: "invalid-policy",
              message: error.message,
            }),
        ),
      );
      if (hooks?.onEnsure !== undefined) {
        yield* hooks.onEnsure({
          runId: input.runId,
          nodeId: input.nodeId,
          keyGeneration: input.keyGeneration,
          gatewayPrivateKey: input.gatewayPrivateKey,
          gatewayPublicKey: input.gatewayPublicKey,
          clientPublicKey: input.clientPublicKey,
          reachSubnet: subnet.cidr,
          gateway,
        });
      }
      return { gateway, reachSubnet: subnet.cidr, aliases };
    }),
  removeGateway: (input) => (hooks?.onRemove === undefined ? Effect.void : hooks.onRemove(input)),
});

export const passthroughGatewayLayer: Layer.Layer<PairedNodeGatewayController> = Layer.succeed(
  PairedNodeGatewayController,
  makePassthroughGatewayController(),
);
