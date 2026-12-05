/**
 * The in-VM agent (`microvm-image/agent.mjs`), spawned for real with a fake `sealantd` (a Unix
 * socket echo server that records its environment) and a fake `sealantctl` (records argv, can
 * stall) on PATH: lifecycle hooks, the launch push (auth, files, daemon env), health, the
 * WebSocket ↔ control-socket relay, and the bounded capture flush in the suspend/terminate hooks.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Predicate, Schema } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import {
  AGENT_CONTROL_ROUTE,
  AGENT_HEALTH_ROUTE,
  AGENT_LAUNCH_ROUTE,
  AGENT_RECOVER_ROUTE,
  agentHealthResponseSchema,
  agentLaunchResponseSchema,
  agentRecoverResponseSchema,
  HOOK_ROUTE_PREFIX,
  launchSecretForRun,
  type AgentLaunchRequest,
} from "./agent-contract.js";

/** What the fake sealantd writes about its latest boot. */
const BootRecord = Schema.fromJsonString(
  Schema.Struct({
    argv: Schema.Array(Schema.String),
    env: Schema.Record(Schema.String, Schema.String),
  }),
);
const readBootRecord = async (file: string) =>
  Schema.decodeUnknownSync(BootRecord)(await readFile(file, "utf8"));

/** The daemon exit an agent's health answer reports, if it reports one. */
const daemonExitOf = (body: unknown): unknown =>
  Predicate.isObject(body) ? body["daemonExit"] : undefined;
const daemonExitCodeOf = (body: unknown): unknown => {
  const exit = daemonExitOf(body);
  return Predicate.isObject(exit) ? exit["code"] : undefined;
};

const AGENT = fileURLToPath(new URL("../../../microvm-image/agent.mjs", import.meta.url));

const FAKE_SEALANTD = `#!/usr/bin/env node
// Fake sealantd: records its argv + environment, then echoes bytes on the control socket.
// The record is published by rename, not by a plain write: the environment it serialises is well
// over a page, and the test reads the file the moment it appears. A plain write would be visible
// to that reader a page at a time (a prefix, not the file).
const fs = require("node:fs");
const net = require("node:net");
const socketPath = process.env.SEALANT_CONTROL_SOCKET;
const record = process.env.FAKE_SEALANTD_RECORD;
const temp = record + ".tmp";
fs.writeFileSync(temp, JSON.stringify({ argv: process.argv.slice(2), env: process.env, pid: process.pid }));
fs.renameSync(temp, record);
// Every daemon this agent started, for the test's teardown (the record keeps only the latest).
fs.appendFileSync(record + ".pids", process.pid + "\\n");
if (process.env.FAKE_SEALANTD_FAIL === "1") {
  // A boot that fails the way a dotfiles apply does: plenty of output first, the reason last.
  for (let line = 0; line < 400; line += 1) process.stdout.write("boot: step " + line + " ok\\n");
  const secrets = JSON.parse(fs.readFileSync(process.env.SEALANT_SECRET_ENV_FILE, "utf8"));
  process.stderr.write(
    "Error: dotfiles: stow failed for package legacy (token control-token, capture " +
      secrets.SEALANT_CAPTURE_TOKEN + ")\\n",
  );
  // Not process.exit(): writes to a pipe can still be queued, and exit would drop them.
  process.exitCode = 3;
} else if (process.env.FAKE_SEALANTD_MULTIBYTE === "1") {
  // A secret, then enough three-byte characters that an 8 KiB window would begin inside it.
  const secrets = JSON.parse(fs.readFileSync(process.env.SEALANT_SECRET_ENV_FILE, "utf8"));
  fs.writeSync(2, secrets.SEALANT_CAPTURE_TOKEN + "\u20ac".repeat(2726));
  process.exit(6);
} else if (process.env.FAKE_SEALANTD_RECOVERY_EXIT76 === "1" && process.argv.includes("--recovery")) {
  // A recovery boot of an executor that never materialized: nothing to save (sealantd exit 76).
  fs.writeSync(2, "sealantd boot: nothing to save: never materialized (/workspace/repo)\\n");
  process.exit(76);
} else if (process.env.FAKE_SEALANTD_EXIT75 === "1" && !process.argv.includes("--recovery")) {
  // A final flush that did not complete: sealantd exits 75 and keeps its staging on the disk,
  // leaving a writer it started behind (same process group; nothing reaps it).
  const writer = require("node:child_process").spawn("sleep", ["30"], { stdio: "ignore" });
  fs.writeFileSync(record + ".writer", String(writer.pid));
  writer.unref();
  fs.writeSync(2, "Error: final capture incomplete; exiting with EX_TEMPFAIL\\n");
  process.exit(75);
} else if (process.env.FAKE_SEALANTD_ORPHAN_DOCKER === "1" && !process.argv.includes("--recovery")) {
  // Review 4 #4: a user writer escaped the daemon under the NAME of one of the agent's helpers
  // (argv[0] \`docker\`), in a session of its own; the daemon then exits 75. On the VM the writer
  // is re-parented to the agent (PID 1). It appends to <record>.orphan every 20 ms.
  const writer = require("node:child_process").spawn(
    process.execPath,
    ["-e", "setInterval(() => require('node:fs').appendFileSync(process.argv[1], 'x'), 20)", record + ".orphan"],
    { argv0: "docker", detached: true, stdio: "ignore" },
  );
  writer.unref();
  fs.writeSync(2, "Error: final capture incomplete; exiting with EX_TEMPFAIL\\n");
  process.exit(75);
} else if (process.env.FAKE_SEALANTD_CRASH === "1") {
  // Dies once the control socket is up, leaving the socket file behind, while a process it
  // started still holds its output pipes open (so the agent never sees them close).
  const server = net.createServer(() => undefined);
  server.listen(socketPath, () => {
    require("node:child_process")
      .spawn("sleep", ["3"], { detached: true, stdio: ["ignore", "inherit", "inherit"] })
      .unref();
    fs.writeSync(2, "Error: sealantd crashed after its control socket was up\\n");
    fs.writeFileSync(record + ".pid", String(process.pid));
    process.exit(5);
  });
} else {
  const server = net.createServer((socket) => socket.pipe(socket));
  server.listen(socketPath);
  process.on("SIGTERM", () => { server.close(); process.exit(0); });
}
`;

const FAKE_SEALANTCTL = `#!/bin/sh
case "$*" in *--help*) printf '%s\\n' "\${FAKE_SEALANTCTL_HELP:-Usage: sealantctl capture flush [OPTIONS]}"; exit 0;; esac
printf '%s\\n' "$*" >> "$FAKE_SEALANTCTL_LOG"
if [ -n "$FAKE_SEALANTCTL_NODE" ]; then exec node -e "$FAKE_SEALANTCTL_NODE"; fi
if [ -n "$FAKE_SEALANTCTL_SLEEP" ]; then sleep "$FAKE_SEALANTCTL_SLEEP"; fi
if [ -n "$FAKE_SEALANTCTL_OUTPUT" ]; then printf '%s\\n' "$FAKE_SEALANTCTL_OUTPUT"; fi
exit "\${FAKE_SEALANTCTL_EXIT:-0}"
`;

const launchSecret = launchSecretForRun("control-token", "run-1");

interface Agent {
  readonly child: ChildProcess;
  readonly port: number;
  readonly dir: string;
  readonly stateDir: string;
  readonly socketPath: string;
  readonly recordFile: string;
  readonly ctlLog: string;
  /** Everything the agent has written to its console (the VM's log group) so far. */
  readonly output: () => string;
  /** Started as PID 1 of its own PID namespace: the daemons' recorded pids are that namespace's. */
  readonly asPid1: boolean;
}

/**
 * Whether this machine lets the agent run as PID 1 of its own PID namespace (an unprivileged user
 * namespace), as it runs on a MicroVM: every orphan is then re-parented to it.
 */
const pid1Available = ((): boolean => {
  try {
    execFileSync("unshare", ["-Urpf", "--mount-proc", "--kill-child", "true"], {
      stdio: "ignore",
      timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
})();

const startAgent = async (
  extraEnv: Record<string, string> = {},
  options: { readonly asPid1?: boolean } = {},
): Promise<Agent> => {
  const dir = await mkdtemp(path.join(tmpdir(), "microvm-agent-"));
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "sealantd"), FAKE_SEALANTD);
  await writeFile(path.join(bin, "sealantctl"), FAKE_SEALANTCTL);
  await chmod(path.join(bin, "sealantd"), 0o755);
  await chmod(path.join(bin, "sealantctl"), 0o755);
  const stateDir = path.join(dir, "state");
  const socketPath = path.join(dir, "control.sock");
  const recordFile = path.join(dir, "sealantd-record.json");
  const ctlLog = path.join(dir, "sealantctl.log");
  const command =
    options.asPid1 === true
      ? ["unshare", "-Urpf", "--mount-proc", "--kill-child", process.execPath, AGENT]
      : [process.execPath, AGENT];
  const child = spawn(command[0] ?? process.execPath, command.slice(1), {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      SEALANT_MICROVM_AGENT_PORT: "0",
      SEALANT_MICROVM_AGENT_STATE_DIR: stateDir,
      SEALANT_CONTROL_SOCKET: socketPath,
      SEALANT_MICROVM_SEALANTD: path.join(bin, "sealantd"),
      FAKE_SEALANTD_RECORD: recordFile,
      FAKE_SEALANTCTL_LOG: ctlLog,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const match = /listening on :(\d+)/.exec(output);
      if (match?.[1] !== undefined) {
        resolve(Number(match[1]));
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.once("exit", (code) => reject(new Error(`agent exited early (${code}): ${output}`)));
  });
  return {
    child,
    port,
    dir,
    stateDir,
    socketPath,
    recordFile,
    ctlLog,
    output: () => output,
    asPid1: options.asPid1 === true,
  };
};

const exited = (child: ChildProcess): Promise<void> =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once("exit", () => resolve()));

/**
 * Stop the agent the way the VM does (SIGTERM: its shutdown stops the daemon's process group and
 * waits for it), then SIGKILL if it has not gone within a bound. A SIGKILLed agent cannot stop the
 * daemon it started detached — on the VM it is PID 1, whose death ends everything; here the daemon
 * would be re-parented to the test's init and outlive the test (the agent.test.ts leak). So every
 * daemon this agent started is killed by its process group last, outside a PID namespace of its
 * own (inside one, the recorded pids are that namespace's, and `unshare --kill-child` ends them).
 */
const stopAgent = async (agent: Agent): Promise<void> => {
  agent.child.kill("SIGTERM");
  const stopped = await Promise.race([
    exited(agent.child).then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
  ]);
  if (!stopped) {
    agent.child.kill("SIGKILL");
    await exited(agent.child);
  }
  if (!agent.asPid1) {
    const pids = await readFile(`${agent.recordFile}.pids`, "utf8").catch(() => "");
    for (const pid of pids
      .split("\n")
      .map(Number)
      .filter((value) => value > 1)) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    }
  }
  await rm(agent.dir, { recursive: true, force: true });
};

const call = async (
  agent: Agent,
  method: string,
  route: string,
  options: { readonly body?: unknown; readonly bearer?: string } = {},
): Promise<{ readonly status: number; readonly body: unknown }> => {
  const response = await fetch(`http://127.0.0.1:${agent.port}${route}`, {
    method,
    headers: {
      ...(options.bearer === undefined ? {} : { authorization: `Bearer ${options.bearer}` }),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return { status: response.status, body: await response.json() };
};

const hook = (agent: Agent, name: string, body?: unknown) =>
  call(agent, "POST", `${HOOK_ROUTE_PREFIX}/${name}`, body === undefined ? {} : { body });

const waitFor = async (predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const launchRequest: AgentLaunchRequest = {
  version: 1,
  runId: "run-1",
  controlToken: "control-token",
  flushTimeoutMs: 400,
  bootEnv: {
    SEALANT_WORKSPACE_SOURCE: "capture",
    SEALANT_CAPTURE_ENDPOINT: "https://mend.example.com/session/s1",
    SEALANT_SECRET_ENV_FILE: "/run/sealant/secrets/env.json",
    SEALANT_DOTFILES_ARCHIVE_DIR: "/run/sealant/dotfiles",
    MEND_SESSION_ID: "1",
  },
  secretEnvJson: JSON.stringify({ SEALANT_CAPTURE_TOKEN: "mst_secret" }),
  dotfiles: {
    manifestJson: '{"archives":[{"file":"0.tar.gz","bootstrap":false}]}\n',
    archives: [{ name: "0.tar.gz", contentBase64: Buffer.from("tarball").toString("base64") }],
  },
};

describe("microvm agent", () => {
  let agent: Agent;
  beforeAll(async () => {
    agent = await startAgent();
  });
  afterAll(async () => {
    await stopAgent(agent);
  });

  it("answers the build hooks and refuses a launch before the run hook delivered a secret", async () => {
    expect((await hook(agent, "ready")).status).toBe(200);
    expect((await hook(agent, "validate")).status).toBe(200);
    expect(
      await call(agent, "POST", AGENT_LAUNCH_ROUTE, { body: launchRequest, bearer: launchSecret }),
    ).toMatchObject({
      status: 503,
    });
    expect((await call(agent, "GET", AGENT_HEALTH_ROUTE)).status).toBe(401);
    expect((await call(agent, "POST", `${HOOK_ROUTE_PREFIX}/nope`)).status).toBe(404);
  });

  it("fails the VM start (500) on a run payload that is not the contract", async () => {
    expect(
      (await hook(agent, "run", { microvmId: "microvm-1", runHookPayload: '{"probe":true}' }))
        .status,
    ).toBe(500);
  });

  it("takes the launch secret from the run hook, then accepts exactly one authorised push", async () => {
    expect(
      await hook(agent, "run", {
        microvmId: "microvm-1",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      }),
    ).toMatchObject({ status: 200 });

    expect(
      await call(agent, "POST", AGENT_LAUNCH_ROUTE, { body: launchRequest, bearer: "wrong" }),
    ).toMatchObject({ status: 401 });
    expect(
      await call(agent, "POST", AGENT_LAUNCH_ROUTE, {
        body: { ...launchRequest, runId: "run-2" },
        bearer: launchSecret,
      }),
    ).toMatchObject({ status: 400 });

    const accepted = await call(agent, "POST", AGENT_LAUNCH_ROUTE, {
      body: launchRequest,
      bearer: launchSecret,
    });
    expect(accepted.status).toBe(200);
    expect(Schema.decodeUnknownSync(agentLaunchResponseSchema)(accepted.body)).toEqual({
      outcome: "booting",
    });

    // The secret env file is private and holds exactly the sealed JSON; dotfiles are staged.
    const secretFile = path.join(agent.stateDir, "secrets", "env.json");
    expect(await readFile(secretFile, "utf8")).toBe(launchRequest.secretEnvJson);
    expect((await stat(secretFile)).mode & 0o777).toBe(0o600);
    expect(await readFile(path.join(agent.stateDir, "dotfiles", "manifest.json"), "utf8")).toBe(
      launchRequest.dotfiles?.manifestJson,
    );
    expect(await readFile(path.join(agent.stateDir, "dotfiles", "0.tar.gz"), "utf8")).toBe(
      "tarball",
    );

    // sealantd boot started with the pushed env, the file paths rewritten to where they were
    // actually written, and the control socket path the relay will use.
    // A missing record is normal (the daemon has not run yet); a malformed one is not, so it is
    // reported rather than retried until the timeout turns it into a bare "condition not met".
    let lastMalformed: string | null = null;
    await waitFor(async () => {
      const raw = await readFile(agent.recordFile, "utf8").catch(() => null);
      if (raw === null) return false;
      try {
        JSON.parse(raw);
        return true;
      } catch (error) {
        lastMalformed = `${error instanceof Error ? error.message : "not JSON"} (${raw.length} bytes)`;
        return false;
      }
    }).catch((error: Error) => {
      throw new Error(
        lastMalformed === null ? error.message : `record never parsed: ${lastMalformed}`,
      );
    });
    const record = await readBootRecord(agent.recordFile);
    expect(record.argv).toEqual(["boot"]);
    expect(record.env).toMatchObject({
      SEALANT_WORKSPACE_SOURCE: "capture",
      SEALANT_CAPTURE_ENDPOINT: "https://mend.example.com/session/s1",
      MEND_SESSION_ID: "1",
      SEALANT_SECRET_ENV_FILE: secretFile,
      SEALANT_DOTFILES_ARCHIVE_DIR: path.join(agent.stateDir, "dotfiles"),
      SEALANT_CONTROL_SOCKET: agent.socketPath,
    });

    // A redelivered push is a 409, whatever it carries; the launch secret is spent.
    expect(
      await call(agent, "POST", AGENT_LAUNCH_ROUTE, { body: launchRequest, bearer: launchSecret }),
    ).toMatchObject({ status: 409 });
  });

  it("reports health with the control token once the daemon's socket exists", async () => {
    await waitFor(async () =>
      stat(agent.socketPath).then(
        () => true,
        () => false,
      ),
    );
    expect((await call(agent, "GET", AGENT_HEALTH_ROUTE, { bearer: "nope" })).status).toBe(401);
    const health = await call(agent, "GET", AGENT_HEALTH_ROUTE, { bearer: "control-token" });
    expect(health.status).toBe(200);
    expect(Schema.decodeUnknownSync(agentHealthResponseSchema)(health.body)).toEqual({
      booted: true,
      controlSocket: true,
    });
  });

  it("relays a WebSocket to the daemon's control socket, control token required", async () => {
    const url = `ws://127.0.0.1:${agent.port}${AGENT_CONTROL_ROUTE}`;
    const refused = new WebSocket(url, { headers: { authorization: "Bearer nope" } });
    const refusal = await new Promise<string>((resolve) => {
      refused.once("error", (error) => resolve(error.message));
    });
    expect(refusal).toContain("401");

    const socket = new WebSocket(url, {
      headers: { authorization: "Bearer control-token" },
      perMessageDeflate: false,
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    // Small, 16-bit and 64-bit length frames all round-trip through the echo daemon in order.
    const payloads = [Buffer.from("hello"), Buffer.alloc(70_000, 7), Buffer.alloc(70_000, 9)];
    const received: Buffer[] = [];
    const done = new Promise<void>((resolve) => {
      socket.on("message", (data: Buffer) => {
        received.push(Buffer.from(data));
        const total = received.reduce((sum, chunk) => sum + chunk.length, 0);
        if (total >= payloads.reduce((sum, chunk) => sum + chunk.length, 0)) resolve();
      });
    });
    for (const payload of payloads) {
      socket.send(payload, { binary: true });
    }
    await done;
    expect(Buffer.concat(received).equals(Buffer.concat(payloads))).toBe(true);
    socket.close();
  });

  it("runs the real flush command in the suspend hook and bounds it in the terminate hook", async () => {
    const suspend = await hook(agent, "suspend");
    expect(suspend.status).toBe(200);
    expect(suspend.body).toMatchObject({
      hook: "suspend",
      flush: { ok: true, exitCode: 0, timedOut: false },
    });
    expect((await readFile(agent.ctlLog, "utf8")).trim().split("\n")).toEqual([
      `--socket ${agent.socketPath} capture flush`,
    ]);

    // A stalled flush is killed at the launch-delivered bound, and the hook says it failed.
    const stalled = await startAgent({ FAKE_SEALANTCTL_SLEEP: "5" });
    try {
      await hook(stalled, "run", {
        microvmId: "microvm-2",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      });
      await call(stalled, "POST", AGENT_LAUNCH_ROUTE, {
        body: launchRequest,
        bearer: launchSecret,
      });
      const startedAt = Date.now();
      const terminate = await hook(stalled, "terminate");
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(terminate.status).toBe(500);
      expect(terminate.body).toMatchObject({
        status: "failed",
        hook: "terminate",
        flush: { ok: false, timedOut: true },
      });
    } finally {
      await stopAgent(stalled);
    }
  });

  const bootedAgent = async (env: Record<string, string>, microvmId: string) => {
    const booted = await startAgent(env);
    await hook(booted, "run", {
      microvmId,
      runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
    });
    await call(booted, "POST", AGENT_LAUNCH_ROUTE, { body: launchRequest, bearer: launchSecret });
    await waitFor(async () =>
      stat(booted.socketPath).then(
        () => true,
        () => false,
      ),
    );
    return booted;
  };

  it("never answers 200 to a hook whose flush failed", async () => {
    const failing = await bootedAgent({ FAKE_SEALANTCTL_EXIT: "3" }, "microvm-fail");
    try {
      for (const name of ["suspend", "terminate"] as const) {
        const answer = await hook(failing, name);
        expect(answer.status).toBe(500);
        expect(answer.body).toMatchObject({
          status: "failed",
          hook: name,
          flush: { ok: false, exitCode: 3 },
        });
      }
    } finally {
      await stopAgent(failing);
    }
    // The daemon ran but reported its flush incomplete: failed too.
    const incomplete = await bootedAgent(
      { FAKE_SEALANTCTL_OUTPUT: '{"pending":0,"complete":false}' },
      "microvm-inc",
    );
    try {
      const answer = await hook(incomplete, "terminate");
      expect(answer.status).toBe(500);
      expect(answer.body).toMatchObject({ flush: { ok: false, complete: false } });
    } finally {
      await stopAgent(incomplete);
    }
  });

  it("answers the hooks without a flush on a VM that boots no capture source", async () => {
    const git = await startAgent();
    try {
      await hook(git, "run", {
        microvmId: "microvm-git",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      });
      await call(git, "POST", AGENT_LAUNCH_ROUTE, {
        body: {
          ...launchRequest,
          bootEnv: {
            SEALANT_WORKSPACE_SOURCE: "git",
            SEALANT_WORKSPACE_REPO_URL: "https://x/y.git",
          },
        },
        bearer: launchSecret,
      });
      await waitFor(async () =>
        stat(git.socketPath).then(
          () => true,
          () => false,
        ),
      );
      expect(await hook(git, "terminate")).toMatchObject({
        status: 200,
        body: { flush: "not-capture" },
      });
      await expect(readFile(git.ctlLog, "utf8")).rejects.toThrow();
    } finally {
      await stopAgent(git);
    }
  });

  it("confirms a final flush only when the daemon reports it complete", async () => {
    const confirmed = await bootedAgent(
      { SEALANT_MICROVM_FINAL_FLUSH: "1", FAKE_SEALANTCTL_OUTPUT: '{"pending":0,"complete":true}' },
      "microvm-final",
    );
    try {
      expect(await hook(confirmed, "terminate")).toMatchObject({
        status: 200,
        body: { status: "ok", flush: { ok: true, complete: true } },
      });
    } finally {
      await stopAgent(confirmed);
    }
    // A final flush the daemon does not confirm is not taken as saved.
    const silent = await bootedAgent({ SEALANT_MICROVM_FINAL_FLUSH: "1" }, "microvm-final-2");
    try {
      expect(await hook(silent, "terminate")).toMatchObject({
        status: 500,
        body: { flush: { ok: false, complete: null } },
      });
    } finally {
      await stopAgent(silent);
    }
  });

  it("asks for a final flush on terminate only once the image enables it", async () => {
    const enabled = await startAgent({
      SEALANT_MICROVM_FINAL_FLUSH: "1",
      FAKE_SEALANTCTL_OUTPUT: '{"pending":0,"complete":true}',
    });
    try {
      await hook(enabled, "run", {
        microvmId: "microvm-3",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      });
      await call(enabled, "POST", AGENT_LAUNCH_ROUTE, {
        body: launchRequest,
        bearer: launchSecret,
      });
      // The hooks flush only once the daemon has booted.
      await waitFor(async () =>
        stat(enabled.socketPath).then(
          () => true,
          () => false,
        ),
      );
      expect((await hook(enabled, "suspend")).status).toBe(200);
      expect((await hook(enabled, "terminate")).status).toBe(200);
      expect((await readFile(enabled.ctlLog, "utf8")).trim().split("\n")).toEqual([
        `--socket ${enabled.socketPath} capture flush`,
        `--socket ${enabled.socketPath} capture flush --final`,
      ]);
    } finally {
      await stopAgent(enabled);
    }

    // Unset, and this daemon's sealantctl has no `--final`: terminate sends the flush it
    // accepts, but nothing can confirm the VM's captures saved, so the hook is not answered 200.
    const terminate = await hook(agent, "terminate");
    expect(terminate.status).toBe(500);
    expect(terminate.body).toMatchObject({ flush: { ok: false, final: "unsupported" } });
    expect((await readFile(agent.ctlLog, "utf8")).trim().split("\n").at(-1)).toBe(
      `--socket ${agent.socketPath} capture flush`,
    );
  });

  it("asks for a final flush on terminate when the daemon's sealantctl offers it, unset by the image", async () => {
    // Review 2 RISK: the image never set SEALANT_MICROVM_FINAL_FLUSH, so terminate always sent the
    // ordinary flush. Unset now means: ask sealantctl whether it has `--final`, and use it.
    const capable = await startAgent({
      FAKE_SEALANTCTL_HELP:
        "Usage: sealantctl capture flush [--final] [--deadline <MS>] [--grace <MS>]",
      FAKE_SEALANTCTL_OUTPUT: '{"pending":0,"complete":true}',
    });
    try {
      await hook(capable, "run", {
        microvmId: "microvm-5",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      });
      await call(capable, "POST", AGENT_LAUNCH_ROUTE, {
        body: launchRequest,
        bearer: launchSecret,
      });
      await waitFor(async () =>
        stat(capable.socketPath).then(
          () => true,
          () => false,
        ),
      );
      expect((await hook(capable, "terminate")).status).toBe(200);
      expect((await readFile(capable.ctlLog, "utf8")).trim().split("\n").at(-1)).toBe(
        `--socket ${capable.socketPath} capture flush --final`,
      );
    } finally {
      await stopAgent(capable);
    }
  });

  it("publishes launch material whole: a concurrent reader never sees a partial file", async () => {
    // Launch material is written while `sealantd boot` (and anything else in the VM) may already
    // be opening it. Each file must appear all-at-once. The payload is deliberately many pages:
    // a plain write is visible to a reader a page at a time, so a prefix would be observable.
    const padding = "p".repeat(512 * 1024);
    const archiveBody = Buffer.alloc(192 * 1024, 0x41);
    const contentBase64 = archiveBody.toString("base64");
    const archiveNames = Array.from({ length: 6 }, (_, index) => `${index}.tar.gz`);
    const bigRequest: AgentLaunchRequest = {
      ...launchRequest,
      secretEnvJson: JSON.stringify({ SEALANT_CAPTURE_TOKEN: "mst_secret", padding }),
      dotfiles: {
        manifestJson: JSON.stringify({ archives: archiveNames, padding }),
        archives: archiveNames.map((name) => ({ name, contentBase64 })),
      },
    };

    const racing = await startAgent();
    try {
      await hook(racing, "run", {
        microvmId: "microvm-3",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      });
      const secretFile = path.join(racing.stateDir, "secrets", "env.json");
      const manifestFile = path.join(racing.stateDir, "dotfiles", "manifest.json");
      const archiveFiles = archiveNames.map((name) => path.join(racing.stateDir, "dotfiles", name));

      let launched = false;
      const launch = call(racing, "POST", AGENT_LAUNCH_ROUTE, {
        body: bigRequest,
        bearer: launchSecret,
      }).finally(() => {
        launched = true;
      });

      // Bounded and sleepless: every read awaits real I/O, which is the only yield the loop needs.
      const partial: string[] = [];
      let seen = 0;
      for (let iteration = 0; iteration < 200_000; iteration += 1) {
        if (launched) break;
        for (const file of [secretFile, manifestFile]) {
          const raw = await readFile(file, "utf8").catch(() => null);
          if (raw === null) continue;
          seen += 1;
          try {
            JSON.parse(raw);
          } catch (error) {
            partial.push(
              `${path.basename(file)}: ${error instanceof Error ? error.message : "not JSON"} (${raw.length} B)`,
            );
          }
          if (file === secretFile) {
            const mode = await stat(file).then(
              (stats) => stats.mode & 0o777,
              () => 0o600,
            );
            // Secret bytes must never be readable by anyone but the owner, not even in passing.
            if (mode !== 0o600) partial.push(`${path.basename(file)}: mode ${mode.toString(8)}`);
          }
        }
        for (const file of archiveFiles) {
          const raw = await readFile(file).catch(() => null);
          if (raw === null) continue;
          seen += 1;
          if (!raw.equals(archiveBody)) {
            partial.push(`${path.basename(file)}: ${raw.length} of ${archiveBody.length} B`);
          }
        }
      }
      expect(await launch).toMatchObject({ status: 200 });
      expect(partial.slice(0, 5)).toEqual([]);
      // The loop has to have actually observed the files, or it proves nothing.
      expect(seen).toBeGreaterThan(0);
      expect(await readFile(secretFile, "utf8")).toBe(bigRequest.secretEnvJson);
    } finally {
      await stopAgent(racing);
    }
  });

  it("reports why sealantd exited: the tail of its output, bounded and redacted", async () => {
    const failing = await startAgent({ FAKE_SEALANTD_FAIL: "1" });
    try {
      await hook(failing, "run", {
        microvmId: "microvm-4",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      });
      const secretEnvJson = JSON.stringify({ SEALANT_CAPTURE_TOKEN: "mst_capture_secret" });
      expect(
        await call(failing, "POST", AGENT_LAUNCH_ROUTE, {
          body: { ...launchRequest, secretEnvJson },
          bearer: launchSecret,
        }),
      ).toMatchObject({ status: 200 });

      let health: { readonly status: number; readonly body: unknown } | undefined;
      await waitFor(async () => {
        health = await call(failing, "GET", AGENT_HEALTH_ROUTE, { bearer: "control-token" });
        return daemonExitOf(health.body) !== undefined;
      });
      expect(health?.status).toBe(503);
      const parsed = Schema.decodeUnknownSync(agentHealthResponseSchema)(health?.body);
      expect(parsed.daemonExit).toMatchObject({ code: 3, signal: null });
      const output = parsed.daemonExit?.output ?? "";
      // The reason (stderr) comes last, whole, with the launch's secrets redacted.
      expect(output).toMatch(
        /\nError: dotfiles: stow failed for package legacy \(token \[redacted\], capture \[redacted\]\)$/,
      );
      expect(output).not.toContain("control-token");
      expect(output).not.toContain("mst_capture_secret");
      // Bounded: the earliest lines of a long boot are gone, the latest are kept.
      expect(output.length).toBeLessThanOrEqual(4096);
      expect(output).not.toContain("boot: step 0 ok");
      expect(output).toContain("boot: step 399 ok");
      // The console still receives every byte, unredacted, as before.
      expect(failing.output()).toContain("boot: step 0 ok");
      expect(failing.output()).toContain("stow failed for package legacy");
    } finally {
      await stopAgent(failing);
    }
  });

  it("reports no part of a secret cut at the edge of the kept output, whatever the characters", async () => {
    const failing = await startAgent({ FAKE_SEALANTD_MULTIBYTE: "1" });
    try {
      await hook(failing, "run", {
        microvmId: "microvm-6",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      });
      const secretEnvJson = JSON.stringify({ SEALANT_CAPTURE_TOKEN: "mst_capture_secret" });
      expect(
        await call(failing, "POST", AGENT_LAUNCH_ROUTE, {
          body: { ...launchRequest, secretEnvJson },
          bearer: launchSecret,
        }),
      ).toMatchObject({ status: 200 });

      let health: { readonly status: number; readonly body: unknown } | undefined;
      await waitFor(async () => {
        health = await call(failing, "GET", AGENT_HEALTH_ROUTE, { bearer: "control-token" });
        return daemonExitOf(health.body) !== undefined;
      });
      const output =
        Schema.decodeUnknownSync(agentHealthResponseSchema)(health?.body).daemonExit?.output ?? "";
      expect(output).not.toContain("secret");
      expect(output).toBe(`[redacted]${"\u20ac".repeat(2726)}`);
    } finally {
      await stopAgent(failing);
    }
  });

  it("never reports a daemon that has exited as healthy, even before its output has drained", async () => {
    const crashing = await startAgent({ FAKE_SEALANTD_CRASH: "1" });
    try {
      await hook(crashing, "run", {
        microvmId: "microvm-5",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      });
      expect(
        await call(crashing, "POST", AGENT_LAUNCH_ROUTE, {
          body: launchRequest,
          bearer: launchSecret,
        }),
      ).toMatchObject({ status: 200 });

      // Once the daemon is gone (reaped by the agent), and while its pipes are still held open,
      // the stale socket file must not make it look healthy.
      let pid = 0;
      await waitFor(async () => {
        pid = Number(await readFile(`${crashing.recordFile}.pid`, "utf8").catch(() => "0"));
        return pid > 0;
      });
      await waitFor(async () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      });
      const early = await call(crashing, "GET", AGENT_HEALTH_ROUTE, { bearer: "control-token" });
      expect(early.status).toBe(503);
      expect(early.body).toMatchObject({ booted: true, controlSocket: true });

      // The exit is reported once the drain wait is over, with what the daemon last wrote.
      let health: { readonly status: number; readonly body: unknown } | undefined;
      await waitFor(async () => {
        health = await call(crashing, "GET", AGENT_HEALTH_ROUTE, { bearer: "control-token" });
        return daemonExitOf(health.body) !== undefined;
      });
      expect(health?.status).toBe(503);
      expect(Schema.decodeUnknownSync(agentHealthResponseSchema)(health?.body).daemonExit).toEqual({
        code: 5,
        signal: null,
        output: "Error: sealantd crashed after its control socket was up",
      });
    } finally {
      await stopAgent(crashing);
    }
  });

  it("answers the hooks with a no-op before boot and rejects non-hook routes", async () => {
    const fresh = await startAgent();
    try {
      expect(await hook(fresh, "terminate")).toMatchObject({
        status: 200,
        body: { flush: "not-booted" },
      });
      expect((await call(fresh, "GET", "/")).status).toBe(404);
      expect((await call(fresh, "GET", AGENT_CONTROL_ROUTE)).status).toBe(426);
    } finally {
      await stopAgent(fresh);
    }
  });
});

describe("microvm agent · recovery of a daemon that exited on a live VM (review 3 #7)", () => {
  const recoverBody = {
    version: 1,
    runId: "run-1",
    secretEnvJson: JSON.stringify({ SEALANT_CAPTURE_TOKEN: "mst_recovery_token" }),
  };

  it("starts sealantd again on its own disk in recovery mode with the kept capture token", async () => {
    // Review 3 #7: the agent had no way to boot sealantd again, so a VM whose daemon exited 75
    // kept its staging only until the platform's cap destroyed it.
    const agent = await startAgent({ FAKE_SEALANTD_EXIT75: "1" });
    try {
      await hook(agent, "run", {
        microvmId: "microvm-7",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      });
      expect(
        await call(agent, "POST", AGENT_LAUNCH_ROUTE, {
          body: {
            ...launchRequest,
            bootEnv: { ...launchRequest.bootEnv, SEALANT_CAPTURE_LAUNCH_ID: "launch-7" },
          },
          bearer: launchSecret,
        }),
      ).toMatchObject({ status: 200 });
      await waitFor(async () => {
        const health = await call(agent, "GET", AGENT_HEALTH_ROUTE, { bearer: "control-token" });
        return daemonExitCodeOf(health.body) === 75;
      });

      // Only the control token may ask; the request names this VM's run and only the token.
      expect(
        await call(agent, "POST", AGENT_RECOVER_ROUTE, { body: recoverBody, bearer: "wrong" }),
      ).toMatchObject({ status: 401 });
      expect(
        await call(agent, "POST", AGENT_RECOVER_ROUTE, {
          body: { ...recoverBody, runId: "run-2" },
          bearer: "control-token",
        }),
      ).toMatchObject({ status: 400 });
      expect(
        await call(agent, "POST", AGENT_RECOVER_ROUTE, {
          body: { ...recoverBody, secretEnvJson: JSON.stringify({ OTHER: "x" }) },
          bearer: "control-token",
        }),
      ).toMatchObject({ status: 400 });

      const recovered = await call(agent, "POST", AGENT_RECOVER_ROUTE, {
        body: recoverBody,
        bearer: "control-token",
      });
      expect(recovered.status).toBe(200);
      expect(Schema.decodeUnknownSync(agentRecoverResponseSchema)(recovered.body)).toEqual({
        outcome: "restarted",
      });

      await waitFor(async () => {
        const health = await call(agent, "GET", AGENT_HEALTH_ROUTE, { bearer: "control-token" });
        return health.status === 200;
      });
      const record = await readBootRecord(agent.recordFile);
      // `sealantd boot --recovery` with the first boot's environment.
      expect(record.argv).toEqual(["boot", "--recovery"]);
      expect(record.env["SEALANT_WORKSPACE_SOURCE"]).toBe("capture");
      expect(record.env["SEALANT_CAPTURE_ENDPOINT"]).toBe("https://mend.example.com/session/s1");
      expect(record.env["SEALANT_DOTFILES_ARCHIVE_DIR"]).toBeUndefined();
      // The recovery boot is the same launch: it names it as the first boot did.
      expect(record.env["SEALANT_CAPTURE_LAUNCH_ID"]).toBe("launch-7");
      // Its secret env file is the first boot's, holding the capture token kept for it.
      const secretFile = record.env["SEALANT_SECRET_ENV_FILE"] ?? "";
      expect(secretFile).toBe(path.join(agent.stateDir, "secrets", "env.json"));
      expect(JSON.parse(await readFile(secretFile, "utf8"))).toEqual({
        SEALANT_CAPTURE_TOKEN: "mst_recovery_token",
      });
      expect((await stat(secretFile)).mode & 0o777).toBe(0o600);
      // The writer the dead daemon left was killed before anything started.
      const writer = Number(await readFile(`${agent.recordFile}.writer`, "utf8"));
      expect(writer).toBeGreaterThan(0);
      await waitFor(async () => {
        try {
          process.kill(writer, 0);
          return false;
        } catch {
          return true;
        }
      });

      // It runs now: a second request changes nothing.
      expect(
        (
          await call(agent, "POST", AGENT_RECOVER_ROUTE, {
            body: recoverBody,
            bearer: "control-token",
          })
        ).body,
      ).toEqual({ outcome: "running" });
    } finally {
      await stopAgent(agent);
    }
  });

  it.skipIf(!pid1Available)(
    "kills an orphan writer that carries a helper's name, and spares only what the agent started (review 4 #4)",
    async () => {
      // Review 4 #4: the agent spared every child of PID 1 whose argv[0] was docker, dockerd or
      // sealantctl, with its subtree; an orphan user writer named `docker` survived the recovery,
      // wrote through the recovered daemon's final flush, and was lost with the VM.
      // The agent's in-flight sealantctl starts a process of its own, which writes: sealantctl
      // itself is spared (the agent started it), what runs under it is not (decision 4: no
      // control-peer exemption). It lives 1 s, then exits 0.
      const sealantctlChildFile = path.join(
        tmpdir(),
        `sealantctl-child-${String(process.pid)}-${String(Date.now())}`,
      );
      const agent = await startAgent(
        {
          FAKE_SEALANTD_ORPHAN_DOCKER: "1",
          FAKE_SEALANTCTL_NODE: `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`setInterval(() => require("node:fs").appendFileSync(${JSON.stringify(sealantctlChildFile)}, "x"), 20)`)}], { stdio: "ignore" }); setTimeout(() => process.exit(0), 1000);`,
        },
        { asPid1: true },
      );
      try {
        await hook(agent, "run", {
          microvmId: "microvm-7",
          runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
        });
        expect(
          await call(agent, "POST", AGENT_LAUNCH_ROUTE, {
            body: { ...launchRequest, flushTimeoutMs: 5_000 },
            bearer: launchSecret,
          }),
        ).toMatchObject({ status: 200 });
        await waitFor(async () => {
          const health = await call(agent, "GET", AGENT_HEALTH_ROUTE, {
            bearer: "control-token",
          });
          return daemonExitCodeOf(health.body) === 75;
        });
        const orphanFile = `${agent.recordFile}.orphan`;
        const size = async () => (await stat(orphanFile).catch(() => ({ size: 0 }))).size;
        await waitFor(async () => (await size()) > 0);

        // A hook's flush the agent itself started is in flight while the recovery runs.
        const inFlight = hook(agent, "suspend");
        await waitFor(async () =>
          (await readFile(agent.ctlLog, "utf8").catch(() => "")).includes("capture flush"),
        );

        const recovered = await call(agent, "POST", AGENT_RECOVER_ROUTE, {
          body: recoverBody,
          bearer: "control-token",
        });
        expect(recovered.status).toBe(200);
        expect(Schema.decodeUnknownSync(agentRecoverResponseSchema)(recovered.body)).toEqual({
          outcome: "restarted",
        });

        // The orphan named `docker` was killed before the recovery boot: its file stops growing.
        const after = await size();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(await size()).toBe(after);
        // The agent's own sealantctl was spared: its flush ran to its end. What it started was
        // swept like any other writer: its file stops growing.
        const flushed = await inFlight;
        expect(flushed.status).toBe(200);
        const flush = Predicate.isObject(flushed.body) ? flushed.body["flush"] : undefined;
        expect(Predicate.isObject(flush) ? flush["durationMs"] : undefined).toBeGreaterThanOrEqual(
          900,
        );
        const childSize = async () =>
          (await stat(sealantctlChildFile).catch(() => ({ size: 0 }))).size;
        const childAfter = await childSize();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(await childSize()).toBe(childAfter);
        await rm(sealantctlChildFile, { force: true });

        // The recovery boot is told what to spare: the agent (PID 1 here) by pid and start
        // time; no process is spared by its name.
        await waitFor(async () => {
          const record = await readBootRecord(agent.recordFile);
          return record.argv.includes("--recovery");
        });
        const record = await readBootRecord(agent.recordFile);
        const exemptFile = record.env["SEALANT_SWEEP_EXEMPT_FILE"] ?? "";
        expect(exemptFile).toBe(path.join(agent.stateDir, "sweep-exempt.json"));
        const exempt = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              version: Schema.Number,
              exempt: Schema.Array(
                Schema.Struct({
                  pid: Schema.Number,
                  startTime: Schema.String,
                  role: Schema.String,
                }),
              ),
            }),
          ),
        )(await readFile(exemptFile, "utf8"));
        expect(exempt.version).toBe(1);
        expect(exempt.exempt).toContainEqual(
          expect.objectContaining({ pid: 1, role: "agent", startTime: expect.any(String) }),
        );
        expect(exempt.exempt.map((entry) => entry.role)).not.toContain("sealantd");
      } finally {
        await stopAgent(agent);
      }
    },
    20_000,
  );

  it("answers `nothing-to-save` when the recovery boot exits 76, with the daemon's line (e2e 6)", async () => {
    const agent = await startAgent({
      FAKE_SEALANTD_EXIT75: "1",
      FAKE_SEALANTD_RECOVERY_EXIT76: "1",
    });
    try {
      await hook(agent, "run", {
        microvmId: "microvm-7",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      });
      expect(
        await call(agent, "POST", AGENT_LAUNCH_ROUTE, {
          body: launchRequest,
          bearer: launchSecret,
        }),
      ).toMatchObject({ status: 200 });
      await waitFor(async () => {
        const health = await call(agent, "GET", AGENT_HEALTH_ROUTE, { bearer: "control-token" });
        return daemonExitCodeOf(health.body) === 75;
      });
      const recovered = await call(agent, "POST", AGENT_RECOVER_ROUTE, {
        body: recoverBody,
        bearer: "control-token",
      });
      expect(recovered.status).toBe(200);
      expect(Schema.decodeUnknownSync(agentRecoverResponseSchema)(recovered.body)).toEqual({
        outcome: "nothing-to-save",
        detail: "sealantd boot: nothing to save: never materialized (/workspace/repo)",
      });
    } finally {
      await stopAgent(agent);
    }
  });

  it("refuses a recovery of a VM that was never launched", async () => {
    const agent = await startAgent();
    try {
      expect(
        await call(agent, "POST", AGENT_RECOVER_ROUTE, {
          body: recoverBody,
          bearer: "control-token",
        }),
      ).toMatchObject({ status: 401 });
    } finally {
      await stopAgent(agent);
    }
  });
});

/** Whether a process of this pid still exists. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Hygiene (review 9): the tests left their fake daemons running. The agent itself stops the daemon
// it started when it is told to stop; only an uncatchable SIGKILL of a non-PID-1 agent orphans it.
describe("microvm agent · stopping", () => {
  it("stops the daemon it started when it is told to stop, leaving nothing behind", async () => {
    const agent = await startAgent();
    let daemonPid: number | undefined;
    try {
      await hook(agent, "run", {
        microvmId: "microvm-stop",
        runHookPayload: JSON.stringify({ version: 1, runId: "run-1", launchSecret }),
      });
      await call(agent, "POST", AGENT_LAUNCH_ROUTE, { body: launchRequest, bearer: launchSecret });
      await waitFor(async () =>
        stat(agent.socketPath).then(
          () => true,
          () => false,
        ),
      );
      const record: unknown = JSON.parse(await readFile(agent.recordFile, "utf8"));
      daemonPid =
        typeof record === "object" &&
        record !== null &&
        "pid" in record &&
        typeof record.pid === "number"
          ? record.pid
          : undefined;
      expect(daemonPid).toBeGreaterThan(1);
      agent.child.kill("SIGTERM");
      await exited(agent.child);
      await waitFor(async () => daemonPid === undefined || !alive(daemonPid));
    } finally {
      await stopAgent(agent);
    }
  });
});
