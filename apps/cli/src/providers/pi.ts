import { homedir } from "node:os";
import { join } from "node:path";

import { agentAuthCommand } from "./agent-auth.js";

export const authPiCommand = agentAuthCommand(
  "pi",
  () => join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "auth.json"),
  "Run pi and use /login to sign in to ChatGPT.",
);
