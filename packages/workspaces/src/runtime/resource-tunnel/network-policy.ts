import { Effect, Schema } from "effect";

/** Point-to-point WireGuard tunnel subnet shared by Boat and paired-node resource gateways. */
export const RESOURCE_TUNNEL_CIDR = "100.127.255.252/30" as const;
export const RESOURCE_TUNNEL_GATEWAY_IP = "100.127.255.253" as const;
export const RESOURCE_TUNNEL_CLIENT_IP = "100.127.255.254" as const;
export const RESOURCE_TUNNEL_DNS_IP = "100.127.255.253" as const;
export const RESOURCE_TUNNEL_MTU = 1380 as const;
export const RESOURCE_TUNNEL_WG_PORT = 51820 as const;
export const RESOURCE_TUNNEL_KEEPALIVE_SECONDS = 25 as const;

/** Hard UDP datagram ceiling enforced on every resource tunnel carrier frame. */
export const RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES = 65_535 as const;

/** Default bounded WebSocket/channel send backlog before dropping excess UDP datagrams. */
export const RESOURCE_TUNNEL_BACKLOG_BYTES = 1024 * 1024;

const RESOURCE_ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SAFE_GATEWAY_HOST_RE = /^[A-Za-z0-9._:-]{1,253}$/;

export class ResourceTunnelPolicyError extends Schema.TaggedError<ResourceTunnelPolicyError>()(
  "ResourceTunnelPolicyError",
  {
    code: Schema.Literals([
      "invalid-reach-subnet",
      "disallowed-target",
      "invalid-gateway-endpoint",
      "invalid-alias",
    ]),
    message: Schema.String,
  },
) {}

export interface ValidatedReachSubnet {
  readonly cidr: string;
  readonly networkIp: string;
  readonly bridgeIp: string;
  readonly broadcastIp: string;
  readonly prefixLength: 27;
  readonly networkInt: number;
  readonly maskInt: number;
}

export interface GatewayRelayEndpoint {
  readonly host: string;
  readonly port: number;
}

const parseIpv4ToUint32 = (ip: string): number | undefined => {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
};

const uint32ToIpv4 = (value: number): string =>
  `${String((value >>> 24) & 0xff)}.${String((value >>> 16) & 0xff)}.${String((value >>> 8) & 0xff)}.${String(value & 0xff)}`;

const inRange = (ip: number, base: number, prefix: number): boolean => {
  const mask = prefix === 0 ? 0 : (0xffff_ffff << (32 - prefix)) >>> 0;
  return (ip & mask) === (base & mask);
};

const RFC1918_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0a00_0000, 8], // 10.0.0.0/8
  [0xac10_0000, 12], // 172.16.0.0/12
  [0xc0a8_0000, 16], // 192.168.0.0/16
];

const FORBIDDEN_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000_0000, 8], // 0.0.0.0/8 (unspecified)
  [0x7f00_0000, 8], // 127.0.0.0/8 (loopback)
  [0xa9fe_0000, 16], // 169.254.0.0/16 (link-local / cloud metadata)
  [0x6440_0000, 10], // 100.64.0.0/10 (CGNAT / WireGuard tunnel subnet)
  [0xe000_0000, 4], // 224.0.0.0/4 (multicast)
  [0xf000_0000, 4], // 240.0.0.0/4 (reserved)
];

const isRfc1918 = (ip: number): boolean =>
  RFC1918_RANGES.some(([base, prefix]) => inRange(ip, base, prefix));

const isForbiddenIp = (ip: number): boolean =>
  FORBIDDEN_RANGES.some(([base, prefix]) => inRange(ip, base, prefix));

/**
 * Validates that a run's reach subnet is a strict RFC1918 `/27` network (matching `gateway.py`),
 * never overlapping host loopback, link-local metadata, CGNAT/tunnel CIDR, or public space.
 */
export const validateReachSubnet = (
  cidr: string,
): Effect.Effect<ValidatedReachSubnet, ResourceTunnelPolicyError> =>
  Effect.suspend(() => {
    const slash = cidr.indexOf("/");
    if (slash === -1 || cidr.indexOf("/", slash + 1) !== -1) {
      return Effect.fail(
        new ResourceTunnelPolicyError({
          code: "invalid-reach-subnet",
          message: `Reach subnet '${cidr}' must be a strict IPv4 /27 CIDR.`,
        }),
      );
    }
    const ipPart = cidr.slice(0, slash);
    const prefixPart = cidr.slice(slash + 1);
    if (prefixPart !== "27") {
      return Effect.fail(
        new ResourceTunnelPolicyError({
          code: "invalid-reach-subnet",
          message: `Reach subnet '${cidr}' must use prefix length /27.`,
        }),
      );
    }
    const ipInt = parseIpv4ToUint32(ipPart);
    if (ipInt === undefined) {
      return Effect.fail(
        new ResourceTunnelPolicyError({
          code: "invalid-reach-subnet",
          message: `Reach subnet '${cidr}' contains an invalid IPv4 address.`,
        }),
      );
    }
    const maskInt = (0xffff_ffff << 5) >>> 0; // /27 => 32 addresses
    if ((ipInt & maskInt) >>> 0 !== ipInt) {
      return Effect.fail(
        new ResourceTunnelPolicyError({
          code: "invalid-reach-subnet",
          message: `Reach subnet '${cidr}' must have zero host bits.`,
        }),
      );
    }
    const broadcastInt = (ipInt | (~maskInt >>> 0)) >>> 0;
    if (!isRfc1918(ipInt) || !isRfc1918(broadcastInt) || isForbiddenIp(ipInt)) {
      return Effect.fail(
        new ResourceTunnelPolicyError({
          code: "disallowed-target",
          message: `Reach subnet '${cidr}' is outside allowed private RFC1918 ranges.`,
        }),
      );
    }
    const networkIp = uint32ToIpv4(ipInt);
    const bridgeIp = uint32ToIpv4((ipInt + 1) >>> 0);
    const broadcastIp = uint32ToIpv4(broadcastInt);
    return Effect.succeed({
      cidr: `${networkIp}/27`,
      networkIp,
      bridgeIp,
      broadcastIp,
      prefixLength: 27 as const,
      networkInt: ipInt,
      maskInt,
    });
  });

/**
 * Checks whether a destination IPv4 address is an addressable resource container inside `subnet`.
 * Explicitly rejects loopback, link-local, gateway bridge IP, network/broadcast addresses, and
 * any IP outside the run's dedicated `/27` reach subnet (including sibling runs' subnets).
 */
export const isIpv4AllowedInReachSubnet = (ip: string, subnet: ValidatedReachSubnet): boolean => {
  const parsed = parseIpv4ToUint32(ip);
  if (parsed === undefined) return false;
  if (isForbiddenIp(parsed) || !isRfc1918(parsed)) return false;
  if ((parsed & subnet.maskInt) >>> 0 !== subnet.networkInt) return false;
  const normalized = uint32ToIpv4(parsed);
  if (
    normalized === subnet.networkIp ||
    normalized === subnet.bridgeIp ||
    normalized === subnet.broadcastIp
  ) {
    return false;
  }
  return true;
};

/** Validates a DNS resource alias exposed over the tunnel (strict RFC1123 label, no injection). */
export const isValidResourceAlias = (alias: string): boolean => RESOURCE_ALIAS_RE.test(alias);

export const validateResourceAliases = (
  aliases: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, ResourceTunnelPolicyError> =>
  Effect.suspend(() => {
    const deduped: Array<string> = [];
    const seen = new Set<string>();
    for (const raw of aliases) {
      if (!isValidResourceAlias(raw)) {
        return Effect.fail(
          new ResourceTunnelPolicyError({
            code: "invalid-alias",
            message: `Resource alias '${raw}' is not a valid DNS label.`,
          }),
        );
      }
      if (!seen.has(raw)) {
        seen.add(raw);
        deduped.push(raw);
      }
    }
    return Effect.succeed(deduped);
  });

/**
 * Validates the server-side WireGuard gateway UDP endpoint that `ResourceTunnelCarrier` connects
 * its `udp4` socket to.
 */
export const validateGatewayRelayEndpoint = (
  endpoint: GatewayRelayEndpoint,
): Effect.Effect<GatewayRelayEndpoint, ResourceTunnelPolicyError> =>
  Effect.suspend(() => {
    const host = endpoint.host.trim();
    if (!SAFE_GATEWAY_HOST_RE.test(host)) {
      return Effect.fail(
        new ResourceTunnelPolicyError({
          code: "invalid-gateway-endpoint",
          message: `Gateway relay host '${endpoint.host}' is invalid.`,
        }),
      );
    }
    if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65_535) {
      return Effect.fail(
        new ResourceTunnelPolicyError({
          code: "invalid-gateway-endpoint",
          message: `Gateway relay port '${String(endpoint.port)}' must be in 1..65535.`,
        }),
      );
    }
    return Effect.succeed({ host, port: endpoint.port });
  });
