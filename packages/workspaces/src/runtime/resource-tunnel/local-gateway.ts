import { createHash } from "node:crypto";

import { Effect, Redacted, Schema } from "effect";

import { deriveWireGuardPublicKey, wireGuardKeySchema } from "./crypto.js";
import {
  RESOURCE_TUNNEL_CIDR,
  RESOURCE_TUNNEL_CLIENT_IP,
  RESOURCE_TUNNEL_DNS_IP,
  RESOURCE_TUNNEL_GATEWAY_IP,
  RESOURCE_TUNNEL_KEEPALIVE_SECONDS,
  RESOURCE_TUNNEL_MTU,
  ResourceTunnelPolicyError,
  validateReachSubnet,
  validateResourceAliases,
} from "./network-policy.js";

const LOCAL_GATEWAY_OWNER_LABEL = "sealant.node.resource-tunnel";
const LOCAL_GATEWAY_RUN_LABEL = "sealant.node.run_id";
const LOCAL_GATEWAY_NODE_LABEL = "sealant.node.node_id";
const LOCAL_GATEWAY_GENERATION_LABEL = "sealant.node.key_generation";

const IMMUTABLE_IMAGE_RE =
  /^[a-z0-9][a-z0-9._/-]*(?::[0-9]+)?(?:\/[a-z0-9._-]+)*@sha256:[a-f0-9]{64}$/;
const SAFE_DOCKER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

/**
 * Peer configuration delivered over authenticated WSS to a paired node (`mend node`) so it can
 * boot a local Docker WireGuard gateway sidecar container with zero host VPN, zero host
 * `/etc/resolv.conf` edits, and zero inbound ports (ADR 0030 §4.B).
 */
export interface PairedNodeLocalGatewayConfig {
  readonly format: "sealant-node-resource-tunnel-v1";
  readonly runId: string;
  readonly nodeId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly tunnelCidr: typeof RESOURCE_TUNNEL_CIDR;
  readonly gatewayIp: typeof RESOURCE_TUNNEL_GATEWAY_IP;
  readonly clientIp: typeof RESOURCE_TUNNEL_CLIENT_IP;
  readonly dnsIp: typeof RESOURCE_TUNNEL_DNS_IP;
  readonly mtu: typeof RESOURCE_TUNNEL_MTU;
  readonly keepaliveSeconds: typeof RESOURCE_TUNNEL_KEEPALIVE_SECONDS;
  readonly gatewayPublicKey: string;
  readonly clientPublicKey: string;
  /** Passed to the local gateway sidecar over stdin only; never in argv, env, or logs. */
  readonly clientPrivateKey: Redacted.Redacted;
  /** The single linked RFC1918 `/27` resource reach subnet routed through `wg0`. */
  readonly reachSubnet: string;
  /** AllowedIPs programmed on the local WireGuard peer (`reachSubnet` + gateway DNS IP only). */
  readonly allowedIps: readonly [string, `${typeof RESOURCE_TUNNEL_GATEWAY_IP}/32`];
  /** Resource DNS aliases resolvable via `dnsIp` (`100.127.255.253:53`). */
  readonly aliases: ReadonlyArray<string>;
}

/** Deterministic Docker container name for one paired-node run's local resource gateway sidecar. */
export const pairedNodeLocalGatewayName = (nodeId: string, runId: string): string =>
  `mend-node-rtgw-${createHash("sha256")
    .update(JSON.stringify([nodeId, runId]))
    .digest("hex")
    .slice(0, 24)}`;

/**
 * Validates and constructs the canonical paired-node local WireGuard gateway peer configuration.
 * Fails closed on invalid keys, key equality, non-RFC1918/loopback subnets, or unsafe aliases.
 */
export const buildPairedNodeLocalGatewayConfig = (input: {
  readonly runId: string;
  readonly nodeId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly gatewayPublicKey: string;
  readonly clientPublicKey: string;
  readonly clientPrivateKey: Redacted.Redacted;
  readonly reachSubnet: string;
  readonly aliases: ReadonlyArray<string>;
}): Effect.Effect<PairedNodeLocalGatewayConfig, ResourceTunnelPolicyError> =>
  Effect.gen(function* () {
    const validatedSubnet = yield* validateReachSubnet(input.reachSubnet);
    const aliases = yield* validateResourceAliases(input.aliases);
    const gatewayPublicKey = yield* Schema.decodeUnknownEffect(wireGuardKeySchema)(
      input.gatewayPublicKey,
    ).pipe(
      Effect.mapError(
        () =>
          new ResourceTunnelPolicyError({
            code: "disallowed-target",
            message: "Gateway public key is not a valid WireGuard X25519 key.",
          }),
      ),
    );
    const clientPublicKey = yield* Schema.decodeUnknownEffect(wireGuardKeySchema)(
      input.clientPublicKey,
    ).pipe(
      Effect.mapError(
        () =>
          new ResourceTunnelPolicyError({
            code: "disallowed-target",
            message: "Client public key is not a valid WireGuard X25519 key.",
          }),
      ),
    );
    const derivedClientPublic = yield* Effect.try({
      try: () => deriveWireGuardPublicKey(input.clientPrivateKey),
      catch: () =>
        new ResourceTunnelPolicyError({
          code: "disallowed-target",
          message: "Client private key is not a valid WireGuard X25519 key.",
        }),
    });
    if (derivedClientPublic !== clientPublicKey || gatewayPublicKey === clientPublicKey) {
      return yield* new ResourceTunnelPolicyError({
        code: "disallowed-target",
        message: "WireGuard peer keypair failed public-key binding check.",
      });
    }
    if (!Number.isInteger(input.streamId) || input.streamId < 1 || input.streamId > 0x7fff_ffff) {
      return yield* new ResourceTunnelPolicyError({
        code: "disallowed-target",
        message: "Resource tunnel streamId must be a positive 31-bit integer.",
      });
    }
    if (!Number.isInteger(input.keyGeneration) || input.keyGeneration < 1) {
      return yield* new ResourceTunnelPolicyError({
        code: "disallowed-target",
        message: "Resource tunnel keyGeneration must be >= 1.",
      });
    }

    return {
      format: "sealant-node-resource-tunnel-v1",
      runId: input.runId,
      nodeId: input.nodeId,
      streamId: input.streamId,
      keyGeneration: input.keyGeneration,
      tunnelCidr: RESOURCE_TUNNEL_CIDR,
      gatewayIp: RESOURCE_TUNNEL_GATEWAY_IP,
      clientIp: RESOURCE_TUNNEL_CLIENT_IP,
      dnsIp: RESOURCE_TUNNEL_DNS_IP,
      mtu: RESOURCE_TUNNEL_MTU,
      keepaliveSeconds: RESOURCE_TUNNEL_KEEPALIVE_SECONDS,
      gatewayPublicKey,
      clientPublicKey,
      clientPrivateKey: input.clientPrivateKey,
      reachSubnet: validatedSubnet.cidr,
      allowedIps: [validatedSubnet.cidr, `${RESOURCE_TUNNEL_GATEWAY_IP}/32`],
      aliases,
    };
  });

/**
 * Builds hardened `docker create` arguments for the PC-side WireGuard gateway sidecar container:
 * - Zero `--publish` flags (zero inbound host ports).
 * - Read-only rootfs, `--cap-drop ALL`, `--cap-add NET_ADMIN`, `no-new-privileges:true`.
 * - Bounded memory/CPU/PIDs, IPv6 disabled, `tmpfs` mode `0700` for runtime state.
 * - Immutable image repository + `@sha256:...` digest required (rejects bare digests and leading `-`).
 */
export const buildLocalGatewayDockerCreateArgs = (input: {
  readonly nodeId: string;
  readonly runId: string;
  readonly keyGeneration: number;
  readonly workspaceNetwork: string;
  readonly gatewayImage: string;
}): Effect.Effect<ReadonlyArray<string>, ResourceTunnelPolicyError> =>
  Effect.suspend(() => {
    if (!SAFE_DOCKER_NAME_RE.test(input.workspaceNetwork)) {
      return Effect.fail(
        new ResourceTunnelPolicyError({
          code: "disallowed-target",
          message: `Invalid workspace Docker network name '${input.workspaceNetwork}'.`,
        }),
      );
    }
    if (!IMMUTABLE_IMAGE_RE.test(input.gatewayImage)) {
      return Effect.fail(
        new ResourceTunnelPolicyError({
          code: "disallowed-target",
          message: "Local resource gateway image must be pinned by an immutable sha256 digest.",
        }),
      );
    }
    const name = pairedNodeLocalGatewayName(input.nodeId, input.runId);
    return Effect.succeed([
      "create",
      "--name",
      name,
      "--label",
      `${LOCAL_GATEWAY_OWNER_LABEL}=true`,
      "--label",
      `${LOCAL_GATEWAY_NODE_LABEL}=${input.nodeId}`,
      "--label",
      `${LOCAL_GATEWAY_RUN_LABEL}=${input.runId}`,
      "--label",
      `${LOCAL_GATEWAY_GENERATION_LABEL}=${String(input.keyGeneration)}`,
      "--network",
      input.workspaceNetwork,
      "--restart",
      "no",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "NET_ADMIN",
      "--security-opt",
      "no-new-privileges:true",
      "--memory",
      "134217728",
      "--cpus",
      "0.5",
      "--pids-limit",
      "64",
      "--sysctl",
      "net.ipv4.ip_forward=1",
      "--sysctl",
      "net.ipv6.conf.all.disable_ipv6=1",
      "--tmpfs",
      "/run/sealant-tunnel:rw,nosuid,nodev,noexec,size=1m,mode=0700",
      "--",
      input.gatewayImage,
    ]);
  });
