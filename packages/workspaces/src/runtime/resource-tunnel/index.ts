export {
  deriveWireGuardPublicKey,
  generateWireGuardKeyPair,
  ResourceTunnelKeyError,
  sealTunnelKeyPairs,
  unsealTunnelKeyPairs,
  wireGuardKeySchema,
  type WireGuardKeyPair,
} from "./crypto.js";

export {
  isIpv4AllowedInReachSubnet,
  isValidResourceAlias,
  RESOURCE_TUNNEL_BACKLOG_BYTES,
  RESOURCE_TUNNEL_CIDR,
  RESOURCE_TUNNEL_CLIENT_IP,
  RESOURCE_TUNNEL_DNS_IP,
  RESOURCE_TUNNEL_GATEWAY_IP,
  RESOURCE_TUNNEL_KEEPALIVE_SECONDS,
  RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES,
  RESOURCE_TUNNEL_MTU,
  RESOURCE_TUNNEL_WG_PORT,
  ResourceTunnelPolicyError,
  validateGatewayRelayEndpoint,
  validateReachSubnet,
  validateResourceAliases,
  type GatewayRelayEndpoint,
  type ValidatedReachSubnet,
} from "./network-policy.js";

export {
  buildLocalGatewayDockerCreateArgs,
  buildPairedNodeLocalGatewayConfig,
  pairedNodeLocalGatewayName,
  type PairedNodeLocalGatewayConfig,
} from "./local-gateway.js";

export {
  ResourceTunnelCarrier,
  type BoatWsResourceTunnelCarrierInput,
  type PairedNodeResourceTunnelCarrierInput,
  type ResourceTunnelCarrierInput,
  type ResourceTunnelCarrierOptions,
  type ResourceTunnelCarrierService,
} from "./carrier/service.js";
export * as ResourceTunnelCarrierLayer from "./carrier/layer.js";

export {
  PairedNodeResourceTunnelError,
  PairedNodeResourceTunnelManager,
  type ClosePairedNodeResourceTunnelInput,
  type PairedNodeResourceTunnelLookupInput,
  type PairedNodeResourceTunnelManagerService,
  type PairedNodeResourceTunnelStatus,
  type PreparedPairedNodeResourceTunnel,
  type PreparePairedNodeResourceTunnelInput,
  type RotatePairedNodeResourceTunnelInput,
} from "./paired-node/service.js";
export * as PairedNodeResourceTunnelManagerLayer from "./paired-node/layer.js";
