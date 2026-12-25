/** Moved to `@sealant/sdk/host-vm` (`proxy-admin-client.ts`), which a paired computer's host VM runtime shares. */
export {
  createProxyAdminClient,
  PROXY_ADMIN_TIMEOUT_MS,
  type ProxyAdminClient,
  ProxyAdminRefusedError,
  ProxyAdminUnreachableError,
} from "@sealant/sdk/host-vm/proxy-admin-client";
export type {
  ProxyAllowHost,
  ProxyBrokeredSecret,
  ProxyHealth,
  ProxyHeartbeat,
  ProxyPolicyApplied,
  ProxyPolicyDocument,
  ProxyRevoked,
  ProxyRevokeRequest,
} from "@sealant/sdk/host-vm/egress-proxy-types";
