/** Moved to `@sealant/sdk/host-vm` (`isolated-network.ts`), which a paired computer's host VM runtime shares. */
export {
  engineAtLeast,
  GATEWAY_MODE_IPV4_OPTION,
  GATEWAY_MODE_IPV6_OPTION,
  ISOLATED_GATEWAY_MIN_ENGINE,
  type IsolatedGatewaySupport,
  isolatedNetworkCreateArgv,
  type IsolatedNetworkSpec,
  ISOLATION_PROBE_LABEL,
  probeIsolatedGatewaySupport,
} from "@sealant/sdk/host-vm/isolated-network";
