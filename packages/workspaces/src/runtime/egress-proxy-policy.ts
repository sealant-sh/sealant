/** Moved to `@sealant/sdk/host-vm` (`egress-proxy-policy.ts`), which a paired computer's host VM runtime shares. */
export {
  brokeredPlaceholderEnv,
  BrokeredSecretValueMissingError,
  buildProxyPolicyDocument,
  egressPolicyHash,
  type EgressProxyPolicyInput,
  type EgressTombstones,
  grantsOf,
  proxyRevokeRequest,
} from "@sealant/sdk/host-vm/egress-proxy-policy";
export type { EgressProxyHostFacts } from "@sealant/sdk/host-vm/egress-proxy-types";
