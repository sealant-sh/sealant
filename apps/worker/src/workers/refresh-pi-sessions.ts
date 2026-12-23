import { piAuthJsonCopy, provisionPiHome } from "@sealant/credentials";
import { persistPiAuthJsonIfNewer } from "@sealant/workspaces";

import { refreshAgentSessions } from "./refresh-agent-sessions.js";

export const refreshPiSessionCredentials = refreshAgentSessions({
  provider: "pi",
  provision: provisionPiHome,
  copy: piAuthJsonCopy,
  persist: persistPiAuthJsonIfNewer,
  args: ["auth", "print-bearer-token", "--provider", "openai-codex", "--min-expiry", "24h"],
});
