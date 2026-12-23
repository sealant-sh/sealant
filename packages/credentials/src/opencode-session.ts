import { join } from "node:path";

import { provisionAgentHome } from "./agent-session.js";
import { parseAgentAuthJson } from "./payloads.js";

export function provisionOpencodeHome(authJson: string) {
  const parsed = parseAgentAuthJson("opencode", authJson);
  if (!parsed.valid) throw new Error(parsed.reason);
  // OpenCode refreshes only on expiry. Force that decision on the worker's private copy alone.
  const due = JSON.stringify({ openai: { ...parsed.entry, expires: 0 } });
  const session = provisionAgentHome("opencode", ".local/share/opencode/auth.json", due);
  return { ...session, env: { XDG_DATA_HOME: join(session.home, ".local/share") } };
}
