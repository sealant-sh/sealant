import { createHash } from "node:crypto";

import type { ResourceInstanceRepoService, ResourceLinkRepoService } from "@sealant/db";
import type { BoatExecutionTarget } from "@sealant/validators";
import { Effect, Layer, type Redacted } from "effect";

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
import { desiredAttachments } from "../../../resources/reach.js";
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

/**
 * Deterministic `BoatExecutionTarget` built strictly from persisted immutable tunnel identity
 * (`runId`, `nodeId`, `workspaceId`) so gateway creation, rekeying, and removal ALWAYS produce
 * the exact same `OWNER` binding even if the workspace is later unlinked from its resource domain.
 */
export const pairedNodeBoatTarget = (input: {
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
  /** Logical gateway host id (`SEALANT_BOAT_GATEWAY_HOST_ID`) scoping Postgres UDP port allocation. */
  readonly gatewayHostId?: string;
  readonly relayHost: string;
  readonly gatewayImage: string;
  readonly subnets: ResourceSubnets;
  readonly resources: Pick<ResourceRuntime, "attachExecutor" | "detachExecutor">;
  readonly links: Pick<ResourceLinkRepoService, "linkOfRun">;
  readonly instances: Pick<ResourceInstanceRepoService, "list">;
  readonly dockerSocketPath?: string;
  readonly tunnel?: BoatTunnel;
}

/**
 * Production server-side WireGuard gateway controller for paired compute nodes:
 * - Reuses Boat's hardened `DockerBoatTunnel` (`gateway.py` + `dnsmasq` + RFC1918 `/27` reach
 *   subnet) with opt-in ownership-checked container replacement on key rotation (`replaceOnRekey`).
 * - Always validates the DNS aliases of the actual `desiredAttachments` passed to Docker BEFORE
 *   mutating Docker (handling Mend worktree keys like `postgres@wt_123` cleanly).
 * - Requires a DB-allocated UDP listen port (`input.gateway.port`) — never hashes into a port pool.
 * - Removes gateways using the persisted `workspaceId` independent of live resource links.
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

  const hostId = options.gatewayHostId ?? options.relayHost;

  return {
    available: true,
    gatewayHostId: hostId,
    relayHost: options.relayHost,

    ensureGateway: (input) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (input.gatewayHostId !== undefined && input.gatewayHostId !== hostId) {
            return yield* new PairedNodeResourceTunnelError({
              code: "gateway-failed",
              message: "Resource gateway belongs to a different gateway host.",
            });
          }
          if (input.gateway === undefined) {
            return yield* new PairedNodeResourceTunnelError({
              code: "gateway-failed",
              message: "Server-side WireGuard gateway requires a pre-allocated host UDP port.",
            });
          }
          const listenPort = input.gateway.port;
          const validatedGateway = yield* validateGatewayRelayEndpoint({
            host: options.relayHost,
            port: listenPort,
          }).pipe(
            Effect.mapError(
              (error) =>
                new PairedNodeResourceTunnelError({
                  code: "invalid-policy",
                  message: error.message,
                }),
            ),
          );

          const link = yield* options.links.linkOfRun(input.runId).pipe(
            Effect.mapError(
              () =>
                new PairedNodeResourceTunnelError({
                  code: "gateway-failed",
                  message: "Failed to read linked resources for paired-node workspace.",
                }),
            ),
          );
          if (link !== undefined && link.workspaceId !== input.workspaceId) {
            return yield* new PairedNodeResourceTunnelError({
              code: "gateway-failed",
              message: "Linked resource workspace identity did not match tunnel workspace.",
            });
          }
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
            workspaceId: input.workspaceId,
          });
          const ownerName = boatTunnelName(target);

          // Always derive AND validate the aliases of the actual attachments passed to Docker
          // (using `spec.alias`, NEVER compound `definitionId@worktreeId` keys) BEFORE mutating Docker.
          const attachments =
            link === undefined
              ? []
              : desiredAttachments([{ ...link, executor: ownerName }], runningInstances);
          const validatedAttachmentAliases = yield* validateResourceAliases(
            attachments.map((attachment) => attachment.alias),
          ).pipe(
            Effect.mapError(
              (error) =>
                new PairedNodeResourceTunnelError({
                  code: "invalid-policy",
                  message: error.message,
                }),
            ),
          );
          const validatedAliases =
            input.aliases === undefined
              ? validatedAttachmentAliases
              : yield* validateResourceAliases(input.aliases).pipe(
                  Effect.mapError(
                    (error) =>
                      new PairedNodeResourceTunnelError({
                        code: "invalid-policy",
                        message: error.message,
                      }),
                  ),
                );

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

          const endpoint = yield* tunnel
            .ensure({
              target,
              privateKey: input.gatewayPrivateKey,
              peerKey: input.clientPublicKey,
              listenPort,
              link,
              instances: runningInstances,
              replaceOnRekey: input.replaceOnRekey === true,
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

          const validatedSubnet = yield* validateReachSubnet(endpoint.reachSubnet).pipe(
            Effect.mapError(
              (error) =>
                new PairedNodeResourceTunnelError({
                  code: "invalid-policy",
                  message: error.message,
                }),
            ),
          );

          return {
            gateway: validatedGateway,
            reachSubnet: validatedSubnet.cidr,
            aliases: validatedAliases,
          };
        }),
      ),

    removeGateway: (input) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (input.gatewayHostId !== undefined && input.gatewayHostId !== hostId) {
            return yield* new PairedNodeResourceTunnelError({
              code: "gateway-failed",
              message: "Resource gateway belongs to a different gateway host.",
            });
          }
          const target = pairedNodeBoatTarget({
            runId: input.runId,
            nodeId: input.nodeId,
            workspaceId: input.workspaceId,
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
      ),
  };
};

/**
 * Fail-closed gateway controller used in production when no server-side WireGuard gateway host
 * (`SEALANT_BOAT_GATEWAY_RELAY_HOST` + `SEALANT_BOAT_GATEWAY_IMAGE` + Docker resource host) is
 * configured. Never silently acknowledges mutations through a passthrough stub.
 */
export const makeUnavailableGatewayController = (): PairedNodeGatewayControllerService => ({
  available: false,
  ensureGateway: () =>
    Effect.fail(
      new PairedNodeResourceTunnelError({
        code: "gateway-failed",
        message: "No server-side WireGuard resource gateway host is configured for paired nodes.",
      }),
    ),
  removeGateway: () =>
    Effect.fail(
      new PairedNodeResourceTunnelError({
        code: "gateway-failed",
        message: "No server-side WireGuard resource gateway host is configured for paired nodes.",
      }),
    ),
});

export const layerUnavailableGateway: Layer.Layer<PairedNodeGatewayController> = Layer.succeed(
  PairedNodeGatewayController,
  makeUnavailableGatewayController(),
);

/**
 * Test-only pass-through gateway controller where test harnesses supply explicit gateway UDP
 * endpoints / reach subnets and optional hooks driving an in-process authenticated test gateway.
 */
export const makePassthroughGatewayController = (hooks?: {
  readonly onEnsure?: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly workspaceId: string;
    readonly keyGeneration: number;
    readonly gatewayPrivateKey: Redacted.Redacted;
    readonly gatewayPublicKey: string;
    readonly clientPublicKey: string;
    readonly reachSubnet: string;
    readonly gateway: { readonly host: string; readonly port: number };
    readonly replaceOnRekey: boolean;
  }) => Effect.Effect<void, PairedNodeResourceTunnelError>;
  readonly onRemove?: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly workspaceId: string;
  }) => Effect.Effect<void, PairedNodeResourceTunnelError>;
}): PairedNodeGatewayControllerService => ({
  available: true,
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
          workspaceId: input.workspaceId,
          keyGeneration: input.keyGeneration,
          gatewayPrivateKey: input.gatewayPrivateKey,
          gatewayPublicKey: input.gatewayPublicKey,
          clientPublicKey: input.clientPublicKey,
          reachSubnet: subnet.cidr,
          gateway,
          replaceOnRekey: input.replaceOnRekey === true,
        });
      }
      return { gateway, reachSubnet: subnet.cidr, aliases };
    }),
  removeGateway: (input) => (hooks?.onRemove === undefined ? Effect.void : hooks.onRemove(input)),
});

export const layerPassthroughGateway: Layer.Layer<PairedNodeGatewayController> = Layer.succeed(
  PairedNodeGatewayController,
  makePassthroughGatewayController(),
);
