#!/usr/bin/env node
/**
 * Fake Antigravity CLI for antigravity-engine tests: emits canned `--output-format stream-json`
 * events (captured from agy 1.5.30) per its first argument, `--fake-mode=<mode>` (the engine passes
 * the CLI no ambient environment to carry it). The "echo" mode answers with what it was started
 * with, so tests can assert the spawn contract without a network.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , modeArgument, ...argv] = process.argv;
const mode = modeArgument?.replace(/^--fake-mode=/, "") ?? "echo";
const home = process.env.HOME ?? ".";
const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);
/** Writes the events, exits once they are out, and never returns. */
const exitAfter = (code, events) => {
  const lines = events.map((event) => `${JSON.stringify(event)}\n`).join("");
  process.stdout.write(lines, () => process.exit(code));
  return new Promise(() => {});
};
const noUsage = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 };
const fail = (error) => {
  process.stderr.write(`error: ${error}\n`);
  return exitAfter(1, [
    {
      event: "result",
      result: { conversation_id: "", status: "ERROR", response: "", error, usage: noUsage },
    },
  ]);
};
const succeed = (response, extra = {}) =>
  exitAfter(0, [
    { event: "init", conversation_id: "conv_fixture", init: { permission_mode: "strict" } },
    {
      event: "step_update",
      step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "…" },
    },
    {
      event: "result",
      result: {
        conversation_id: "conv_fixture",
        status: "SUCCESS",
        response: `${response}\n`,
        num_turns: 1,
        usage: {
          input_tokens: 12,
          output_tokens: 3,
          thinking_tokens: 1,
          cache_read_tokens: 0,
          total_tokens: 15,
        },
        ...extra,
      },
    },
  ]);

// The real CLI refuses these before it reads a prompt, so the engine's write to stdin breaks.
if (mode === "auth") {
  await fail(
    "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.",
  );
}
if (mode === "signed-out") await fail("authentication failed or timed out");
if (mode === "bad-model") await fail('invalid model selection (--model "ya29.secret-token-value")');
if (mode === "silent") await succeed("");
if (mode === "crash") {
  process.stderr.write("panic: token ya29.secret-token-value in flight\n");
  process.exit(2);
}
if (mode === "hang") {
  // Tests read the pid to see whether the engine stopped this process.
  writeFileSync(join(home, "fake-agy.pid"), String(process.pid));
  setTimeout(() => process.exit(0), 60_000);
} else {
  const message = JSON.parse(readFileSync(0, "utf8")).message.content;
  const schemaFlag = argv.indexOf("--json-schema");
  const schema = schemaFlag === -1 ? null : readJson(argv[schemaFlag + 1]);
  if (mode === "fenced-json") await succeed('Here it is:\n```json\n{"ok":true}\n```');
  if (mode === "prose") await succeed("I would rather not.");
  if (mode === "structured")
    await succeed('Here you go.\n{"title":"t"}', { structured_output: { title: "t" } });
  await succeed(
    JSON.stringify({
      argv,
      message,
      schema,
      cwd: process.cwd(),
      home,
      env: process.env,
      settings: readJson(join(home, ".gemini/antigravity-cli/settings.json")),
      hooks: readJson(join(home, ".gemini/config/hooks.json")),
    }),
  );
}
