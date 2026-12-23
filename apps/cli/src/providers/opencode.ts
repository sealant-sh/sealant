import { homedir } from "node:os";
import { join } from "node:path";

import { agentAuthCommand } from "./agent-auth.js";

export const authOpencodeCommand = agentAuthCommand(
  "opencode",
  () =>
    join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "auth.json"),
  "Run opencode auth login and choose OpenAI and ChatGPT.",
);
