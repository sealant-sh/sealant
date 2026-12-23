import { opencodeAuthJsonCopy, provisionOpencodeHome } from "@sealant/credentials";
import { persistOpencodeAuthJsonIfNewer } from "@sealant/workspaces";

import { refreshAgentSessions } from "./refresh-agent-sessions.js";

// OpenCode 1.19.6 refreshes inside its OpenAI fetch handler, before sending a Responses request.
// Listing models never enters it. A base URL without /v1 keeps /responses out of the plugin's
// /v1/responses rewrite. Port 1 is blocked by fetch, so the model request fails locally after
// auth.set has saved the login. Give the run a title to suppress a second request for one.
export const refreshOpencodeSessionCredentials = refreshAgentSessions({
  provider: "opencode",
  provision: provisionOpencodeHome,
  copy: opencodeAuthJsonCopy,
  persist: persistOpencodeAuthJsonIfNewer,
  args: ["run", "--model", "openai/gpt-5.4", "--title", "Refresh login", "refresh"],
  env: {
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      enabled_providers: ["openai"],
      provider: { openai: { options: { baseURL: "https://127.0.0.1:1/refresh" } } },
    }),
  },
});
