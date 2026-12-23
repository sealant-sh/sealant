import { dirname } from "node:path";

import { provisionAgentHome } from "./agent-session.js";

export function provisionPiHome(authJson: string) {
  const session = provisionAgentHome("pi", ".pi/agent/auth.json", authJson);
  return { ...session, env: { PI_CODING_AGENT_DIR: dirname(session.authPath) } };
}
