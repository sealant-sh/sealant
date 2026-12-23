import { agentAuthPersistence } from "./agent-auth-sync-back.js";

export const persistPiAuthJsonIfNewer = agentAuthPersistence("pi");
