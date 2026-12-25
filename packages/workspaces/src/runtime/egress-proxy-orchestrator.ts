/** Moved to `@sealant/sdk/host-vm` (`egress-proxy.ts`), which a paired computer's host VM runtime shares. */
export {
  DEFAULT_EGRESS_PROXY_IMAGE,
  dockerBridgeCidrs,
  EGRESS_PROXY_ADMIN_SOCKET,
  EGRESS_PROXY_CONTROL_MOUNT,
  EGRESS_PROXY_GID,
  EGRESS_PROXY_LABEL,
  EGRESS_PROXY_PORTS,
  EGRESS_PROXY_UID,
  egressProxyCreateArgv,
  egressProxyName,
  type EgressProxyNetworks,
  EgressProxyOrchestrator,
  type EgressProxyOrchestratorOptions,
  type EgressProxySubnets,
  type EgressRevocationOutcome,
  isolatedNetworkName,
  type LaunchedEgressProxy,
  proxyAddressOf,
  proxyEgressNetworkName,
} from "@sealant/sdk/host-vm/egress-proxy";
export type { EgressProxyLaunch } from "@sealant/sdk/host-vm/egress-proxy-types";
