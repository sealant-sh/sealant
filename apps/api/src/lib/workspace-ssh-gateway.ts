import type { WorkspaceSshGatewayConfig } from "@sealant/workspaces";

import type { ApiSettings } from "../config/service.js";

/** Gateway connect coordinates from the API's settings; undefined when WORKSPACE_SSH_GATEWAY_HOST is unset. */
export const resolveWorkspaceSshGatewayConfig = (
  env: ApiSettings,
): WorkspaceSshGatewayConfig | undefined => {
  const host = env.WORKSPACE_SSH_GATEWAY_HOST?.trim();

  if (host === undefined || host.length === 0) {
    return undefined;
  }

  return {
    host,
    ...(env.WORKSPACE_SSH_GATEWAY_PORT === undefined
      ? {}
      : { port: env.WORKSPACE_SSH_GATEWAY_PORT }),
    ...(env.WORKSPACE_SSH_GATEWAY_USERNAME_PREFIX === undefined
      ? {}
      : { usernamePrefix: env.WORKSPACE_SSH_GATEWAY_USERNAME_PREFIX }),
  };
};
