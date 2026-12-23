import { checkAgentRefresh } from "./agent-session.fixture.js";
import { refreshOpencodeSessionCredentials } from "./refresh-opencode-sessions.js";

checkAgentRefresh(
  "opencode",
  refreshOpencodeSessionCredentials,
  `
assert.deepEqual(process.argv.slice(2,5),["run","--model","openai/gpt-5.4"]);
assert.equal(process.env.XDG_DATA_HOME,home+"/.local/share");
const config=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
assert.equal(config.provider.openai.options.baseURL,"https://127.0.0.1:1/refresh");
const file=process.env.XDG_DATA_HOME+"/opencode/auth.json";
`,
);
