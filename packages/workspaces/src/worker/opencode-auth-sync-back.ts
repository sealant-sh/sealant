import { agentAuthPersistence } from "./agent-auth-sync-back.js";

export const persistOpencodeAuthJsonIfNewer = agentAuthPersistence("opencode");
