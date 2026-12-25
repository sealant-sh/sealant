/** Moved to `@sealant/sdk/host-vm` (`proxy-admin-client.ts`), which a paired computer's host VM runtime shares. */
export {
  createProxyAdminClient,
  PROXY_ADMIN_TIMEOUT_MS,
  type ProxyAdminClient,
  ProxyAdminRefusedError,
  ProxyAdminUnreachableError,
  type ProxyAllowHost,
  type ProxyBrokeredSecret,
  type ProxyHealth,
  type ProxyHeartbeat,
  type ProxyPolicyApplied,
  type ProxyPolicyDocument,
  type ProxyRevoked,
  type ProxyRevokeRequest,
} from "@sealant/sdk/host-vm";
