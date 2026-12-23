import { checkAgentRefresh } from "./agent-session.fixture.js";
import { refreshPiSessionCredentials } from "./refresh-pi-sessions.js";

checkAgentRefresh(
  "pi",
  refreshPiSessionCredentials,
  `
assert.deepEqual(process.argv.slice(2),["auth","print-bearer-token","--provider","openai-codex","--min-expiry","24h"]);
assert.equal(process.env.PI_CODING_AGENT_DIR,home+"/.pi/agent");
const file=process.env.PI_CODING_AGENT_DIR+"/auth.json";
`,
);
