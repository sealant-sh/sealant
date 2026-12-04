#!/usr/bin/env node
/**
 * Fake Codex CLI for codex-engine tests: emits canned `--json` JSONL shapes (captured from the
 * real CLI's `codex exec --json` output) per its first argument, `--fake-mode=<mode>` (the engine
 * passes the CLI no ambient environment to carry it). The "echo" mode reports its argv and env back
 * through the agent message so tests can assert the spawn contract without a network.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , modeArgument, ...argv] = process.argv;
const mode = modeArgument?.replace(/^--fake-mode=/, "") ?? "echo";
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

if (mode === "echo") {
  emit({ type: "thread.started", thread_id: "thread_fixture" });
  emit({ type: "turn.started" });
  const payload = {
    argv,
    codexHome: process.env.CODEX_HOME ?? null,
    home: process.env.HOME ?? null,
    env: Object.keys(process.env),
  };
  emit({
    type: "item.completed",
    item: { id: "item_0", type: "agent_message", text: JSON.stringify(payload) },
  });
  emit({
    type: "turn.completed",
    usage: {
      input_tokens: 12,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
    },
  });
  process.exit(0);
}

if (mode === "fail") {
  process.stderr.write("boom: request rejected, token sk-secret-token-value in flight\n");
  process.exit(2);
}

if (mode === "auth") {
  process.stderr.write(
    "ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket: HTTP error: 401 Unauthorized\n",
  );
  process.exit(1);
}

if (mode === "turn-failed") {
  emit({ type: "thread.started", thread_id: "thread_fixture" });
  emit({ type: "turn.started" });
  emit({
    type: "turn.failed",
    error: { message: "stream disconnected before completion: quota for sk-secret-token-value" },
  });
  process.stderr.write("ERROR codex_exec: turn failed\n");
  process.exit(1);
}

if (mode === "hang") {
  // Tests read the pid to see whether the engine stopped this process.
  writeFileSync(join(process.env.CODEX_HOME ?? ".", "fake-codex.pid"), String(process.pid));
  emit({ type: "thread.started", thread_id: "thread_fixture" });
  setTimeout(() => process.exit(0), 60_000);
}
