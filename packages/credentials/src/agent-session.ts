import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { AgentAuthProvider } from "./payloads.js";
import { makePrivateDir } from "./private-dir.js";

/** Only the refresh worker owns this directory. No workspace file is read back. */
export function provisionAgentHome(
  provider: AgentAuthProvider,
  relative: string,
  authJson: string,
) {
  return makePrivateDir(`sealant-${provider}-session-`, undefined, (home) => {
    const authPath = join(home, relative);
    mkdirSync(dirname(authPath), { recursive: true, mode: 0o700 });
    writeFileSync(authPath, authJson, { mode: 0o600 });
    return {
      home,
      authPath,
      read: () => readFileSync(authPath, "utf8"),
      remove: () => rmSync(home, { recursive: true, force: true }),
    };
  });
}
