import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import {
  connect as connectSocket,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

/**
 * SSH channels through this gateway to a real sealantd, with an SSH client on a connection that
 * stays open, as an OpenSSH ControlMaster or VS Code keeps one: closing a channel stops what it
 * ran, stderr reaches the client's stderr, a command asked for with a terminal gets one, a slow
 * reader gets all of a large forward or command output, a command that exits while its client is
 * paused keeps its tail, and a control connection that failed or dropped is opened again. Only the
 * API is a stand-in, answering the routes the gateway calls; the gateway reaches the daemon through
 * a relay the tests can cut.
 */
import { Effect } from "effect";
import ssh2 from "ssh2";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseAuthorizedKeys } from "./authorized-keys.js";
import { startSshGatewayServer } from "./gateway-server.js";
import { generateEd25519KeyPair } from "./host-key.js";

const { Client } = ssh2;
type SshClient = InstanceType<typeof Client>;
type ClientChannel = Parameters<Parameters<SshClient["exec"]>[1]>[1];

const SEALANTD_BIN =
  process.env["SEALANTD_BIN"] ??
  fileURLToPath(new URL("../../../../sealantd/target/debug/sealantd", import.meta.url));
const hasSealantd = existsSync(SEALANTD_BIN);

if (process.env["REQUIRE_SEALANTD"] === "1" && !hasSealantd) {
  throw new Error(`REQUIRE_SEALANTD=1, and no sealantd at ${SEALANTD_BIN}; set SEALANTD_BIN.`);
}

const WORKSPACE_ID = "wks_channels";
const person = generateEd25519KeyPair();

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => {
        if (address === null || typeof address === "string") {
          reject(new Error("no port"));
          return;
        }
        resolve(address.port);
      });
    });
  });

let stopDaemon: (() => void) | undefined;
let relay: NetServer | undefined;
/** Every connection through the relay, gateway side, until it closes. */
const relayed = new Set<Socket>();
/** How many more `ssh-target` answers the stand-in API refuses, as an API restarting would. */
let refuseTargets = 0;
let api: Server | undefined;
let gateway: { stop: () => Promise<void> } | undefined;
let gatewayPort = 0;

beforeAll(async () => {
  if (!hasSealantd) return;
  const dir = mkdtempSync(`${tmpdir()}/sealantd-gateway-channels-`);
  const socketPath = `${dir}/control.sock`;
  const child = spawn(
    SEALANTD_BIN,
    ["--socket", socketPath, "--workspace", dir, "--log-level", "warn"],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  stopDaemon = () => {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  };
  for (let attempt = 0; attempt < 400 && !existsSync(socketPath); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!existsSync(socketPath)) throw new Error("sealantd never created its control socket");

  // The gateway's control connections go through this relay, so a test can cut them as a
  // dropped network or a restarting workspace proxy would.
  const relayPath = `${dir}/relay.sock`;
  relay = createNetServer((gatewaySide) => {
    const daemonSide = connectSocket(socketPath);
    relayed.add(gatewaySide);
    gatewaySide.once("close", () => {
      relayed.delete(gatewaySide);
      daemonSide.destroy();
    });
    daemonSide.once("close", () => gatewaySide.destroy());
    gatewaySide.on("error", () => undefined);
    daemonSide.on("error", () => undefined);
    gatewaySide.pipe(daemonSide).pipe(gatewaySide);
  });
  await new Promise<void>((resolve) => relay?.listen(relayPath, resolve));

  api = createHttpServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const isTarget = request.url === `/v1/workspaces/${WORKSPACE_ID}/ssh-target`;
      const refused = isTarget && refuseTargets > 0;
      if (refused) refuseTargets -= 1;
      response.writeHead(isTarget && !refused ? 200 : 503, {
        "content-type": "application/json",
      });
      response.end(
        JSON.stringify({
          workspaceId: WORKSPACE_ID,
          attemptId: "run_1",
          runtime: {
            adapter: "docker",
            resourceId: "container-1",
            reference: "container-1",
            status: "ready",
            endpoint: `unix://${relayPath}`,
          },
          // Runs as whoever runs this sealantd.
          sessionUser: null,
        }),
      );
    });
  });
  const apiPort = await freePort();
  await new Promise<void>((resolve) => api?.listen(apiPort, "127.0.0.1", resolve));

  gatewayPort = await freePort();
  gateway = await startSshGatewayServer({
    runPrepare: (effect, signal) => Effect.runPromise(effect, { signal }),
    host: "127.0.0.1",
    port: gatewayPort,
    hostKey: generateEd25519KeyPair().private,
    allowedClientKeys: parseAuthorizedKeys(`${person.public.trim()} usr_alice`),
    workspaceUsernamePrefix: "ws",
    coreApiBaseUrl: `http://127.0.0.1:${String(apiPort)}`,
    gatewayToken: "gateway-test-token",
    lookupPrincipal: () => Promise.resolve({ kind: "not-found" }),
    // The stand-in answers no run calls (recording unavailable), so a stop does not wait on them.
    finishRunsGraceMs: 1_000,
  });
}, 30_000);

afterAll(async () => {
  await gateway?.stop().catch(() => undefined);
  await new Promise<void>((resolve) =>
    api === undefined ? resolve() : api.close(() => resolve()),
  );
  for (const socket of relayed) socket.destroy();
  await new Promise<void>((resolve) =>
    relay === undefined ? resolve() : relay.close(() => resolve()),
  );
  stopDaemon?.();
});

/** A logged-in SSH connection to the workspace. */
const connected = () =>
  new Promise<SshClient>((resolve, reject) => {
    const client = new Client();
    client.once("ready", () => resolve(client));
    client.once("error", reject);
    client.connect({
      host: "127.0.0.1",
      port: gatewayPort,
      username: `ws-${WORKSPACE_ID}`,
      privateKey: person.private,
    });
  });

/** What a channel sent, by stream, and how its command ended. */
interface Finished {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
}

/**
 * Runs `command` on a new channel. Its output and exit are watched from the moment the channel
 * opens: a short command's whole run can arrive with the open, and an exit nobody listens for
 * yet is not kept.
 */
const execOn = (
  client: SshClient,
  command: string,
  options: { pty?: boolean | string; env?: Record<string, string> } = {},
) =>
  new Promise<{
    readonly channel: ClientChannel;
    /** What it printed so far. */
    readonly stdout: () => string;
    readonly finished: Promise<Finished>;
  }>((resolve, reject) => {
    client.exec(
      command,
      {
        ...(options.pty === undefined || options.pty === false
          ? {}
          : { pty: { term: options.pty === true ? "xterm" : options.pty } }),
        ...(options.env === undefined ? {} : { env: options.env }),
      },
      (error, channel) => {
        if (error !== undefined) {
          reject(error);
          return;
        }
        let stdout = "";
        let stderr = "";
        let code: number | null = null;
        channel.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
        channel.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
        channel.on("exit", (exitCode: number | null) => (code = exitCode));
        const finished = new Promise<Finished>((done) => {
          channel.on("close", () => done({ stdout, stderr, code }));
        });
        resolve({ channel, stdout: () => stdout, finished });
      },
    );
  });

const until = async (condition: () => boolean, what: string, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** The first number `output` holds after `label=`, once it does. */
const printedNumber = async (output: () => string, label: string) => {
  const pattern = new RegExp(`${label}=(\\d+)`);
  for (;;) {
    const match = pattern.exec(output());
    if (match?.[1] !== undefined) return Number(match[1]);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Whether `pid` has gone within `ms`. */
const goneWithin = async (pid: number, ms: number) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isRunning(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isRunning(pid);
};

describe.skipIf(!hasSealantd)(
  "closing one channel of a connection that stays open",
  { timeout: 15_000 },
  () => {
    it("ends the shell a closed terminal ran", async () => {
      const client = await connected();
      try {
        const shell = await new Promise<ClientChannel>((resolve, reject) => {
          client.shell({ term: "xterm", cols: 80, rows: 24 }, (error, channel) =>
            error === undefined ? resolve(channel) : reject(error),
          );
        });
        let seen = "";
        shell.on("data", (chunk: Buffer) => (seen += chunk.toString("utf8")));
        shell.write("echo SHELLPID=$$\n");
        const shellPid = await printedNumber(() => seen, "SHELLPID");
        expect(isRunning(shellPid)).toBe(true);

        shell.close();

        expect(await goneWithin(shellPid, 3_000)).toBe(true);
      } finally {
        client.end();
      }
    });

    it("stops a command whose channel closed before it ended", async () => {
      const client = await connected();
      try {
        const { channel, stdout } = await execOn(client, "echo PID=$$; exec sleep 300");
        const commandPid = await printedNumber(stdout, "PID");
        expect(isRunning(commandPid)).toBe(true);

        channel.close();

        expect(await goneWithin(commandPid, 3_000)).toBe(true);
      } finally {
        client.end();
      }
    });
  },
);

describe.skipIf(!hasSealantd)("a command's output through the gateway", () => {
  it("keeps stderr off stdout, and sends both before the exit", async () => {
    const client = await connected();
    try {
      const { finished } = await execOn(client, "echo out1; echo err1 >&2; echo out2; exit 3");
      expect(await finished).toEqual({
        stdout: "out1\nout2\n",
        stderr: "err1\n",
        code: 3,
      });
    } finally {
      client.end();
    }
  });

  it("runs a command in a terminal when the client asked for one first", async () => {
    const client = await connected();
    try {
      const { finished } = await execOn(client, "test -t 0 && test -t 1 && echo HAS_PTY", {
        pty: true,
      });
      const result = await finished;
      expect(result.stdout).toContain("HAS_PTY");
      expect(result.code).toBe(0);
    } finally {
      client.end();
    }
  });
});

describe.skipIf(!hasSealantd)("the terminal a command runs in", () => {
  it("is the one the client's pty-req names when it sent no TERM", async () => {
    const client = await connected();
    try {
      const { finished } = await execOn(client, 'echo "TERM=$TERM"', { pty: "vt220" });
      expect((await finished).stdout).toContain("TERM=vt220");
    } finally {
      client.end();
    }
  });

  it("is the TERM the client sent, over its pty-req's", async () => {
    const client = await connected();
    try {
      const { finished } = await execOn(client, 'echo "TERM=$TERM"', {
        pty: "vt220",
        env: { TERM: "screen-256color" },
      });
      expect((await finished).stdout).toContain("TERM=screen-256color");
    } finally {
      client.end();
    }
  });
});

describe.skipIf(!hasSealantd)(
  "a connection kept open while its control connection fails",
  { timeout: 15_000 },
  () => {
    it("opens the next channel after the first could not reach the workspace", async () => {
      const client = await connected();
      try {
        refuseTargets = 1;
        const refused = await (await execOn(client, "echo first")).finished;
        expect(refused.stderr).toContain("could not start the command");
        expect(refused.code).toBe(1);

        expect(await (await execOn(client, "echo second")).finished).toEqual({
          stdout: "second\n",
          stderr: "",
          code: 0,
        });
      } finally {
        refuseTargets = 0;
        client.end();
      }
    });

    it("opens the next channel after its control connection dropped", async () => {
      const client = await connected();
      try {
        expect((await (await execOn(client, "echo before")).finished).stdout).toBe("before\n");
        const dropped = relayed.size;
        for (const socket of relayed) socket.destroy();
        expect(dropped).toBeGreaterThan(0);
        await until(() => relayed.size === 0, "the relay to close the dropped connection");
        // The gateway sees its control connection close a moment after the relay does.
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(await (await execOn(client, "echo after")).finished).toEqual({
          stdout: "after\n",
          stderr: "",
          code: 0,
        });
      } finally {
        client.end();
      }
    });
  },
);

/** 72 MiB: past the 64 MiB a daemon channel holds unread before it fails. */
const LARGE = 72 * 1024 * 1024;

describe.skipIf(!hasSealantd)("a large forward to a client that reads slowly", () => {
  it("arrives whole and exact, with the workspace side held back while the client waits", async () => {
    const payload = randomBytes(LARGE);
    let written = 0;
    let wroteAll = false;
    const source = createNetServer((socket) => {
      socket.on("error", () => undefined);
      const CHUNK = 256 * 1024;
      const pump = () => {
        while (written < payload.length) {
          const chunk = payload.subarray(written, written + CHUNK);
          written += chunk.length;
          if (!socket.write(chunk)) {
            socket.once("drain", pump);
            return;
          }
        }
        socket.end(() => (wroteAll = true));
      };
      pump();
    });
    await new Promise<void>((resolve) => source.listen(0, "127.0.0.1", resolve));
    const address = source.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const client = await connected();
    try {
      const forward = await new Promise<ClientChannel>((resolve, reject) => {
        client.forwardOut("127.0.0.1", 0, "127.0.0.1", address.port, (error, channel) =>
          error === undefined ? resolve(channel) : reject(error),
        );
      });
      // The client takes nothing for a while: the workspace must wait for it, not send on.
      forward.pause();
      await until(() => wroteAll, "the source to write everything").catch(() => undefined);
      const writtenWhileWaiting = written;

      const hash = createHash("sha256");
      let received = 0;
      await new Promise<void>((resolve) => {
        forward.on("data", (chunk: Buffer) => {
          received += chunk.length;
          hash.update(chunk);
        });
        forward.once("close", () => resolve());
        forward.resume();
      });

      expect(received).toBe(LARGE);
      expect(hash.digest("hex")).toBe(createHash("sha256").update(payload).digest("hex"));
      expect(writtenWhileWaiting).toBeLessThan(LARGE / 2);
    } finally {
      client.end();
      source.close();
    }
  }, 60_000);
});

/**
 * How far process `pid` has read into the file at `path`, from its open file's offset (which a
 * `read`, `splice` or `copy_file_range` all move), or undefined once it has closed it.
 */
const offsetIn = (pid: number, path: string): number | undefined => {
  try {
    const fds = `/proc/${String(pid)}/fd`;
    const fd = readdirSync(fds).find((name) => readlinkSync(`${fds}/${name}`) === path);
    if (fd === undefined) return undefined;
    const match = /^pos:\s+(\d+)$/m.exec(readFileSync(`/proc/${String(pid)}/fdinfo/${fd}`, "utf8"));
    return match?.[1] === undefined ? undefined : Number(match[1]);
  } catch {
    return undefined;
  }
};

describe.skipIf(!hasSealantd || process.platform !== "linux")(
  "a command's large output to a client that reads slowly",
  () => {
    it("arrives whole and exact on stdout, with the command held back while the client waits", async () => {
      const dir = mkdtempSync(`${tmpdir()}/gateway-exec-output-`);
      const payloadPath = `${dir}/payload`;
      const payload = randomBytes(LARGE);
      writeFileSync(payloadPath, payload);
      const client = await connected();
      try {
        // The file is named only by an env request, and the command's pid goes to stderr: a lost
        // env prints nothing, and stderr mixed into stdout breaks the hash.
        const channel = await new Promise<ClientChannel>((resolve, reject) => {
          client.exec(
            'printf \'pid=%s\\n\' "$$" >&2; exec cat "$SLNT_PAYLOAD"',
            { env: { SLNT_PAYLOAD: payloadPath } },
            (error, opened) => (error === undefined ? resolve(opened) : reject(error)),
          );
        });
        let stderr = "";
        let code: number | null = null;
        channel.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
        channel.on("exit", (exitCode: number | null) => (code = exitCode));
        // The client takes nothing for a while: the command must wait for it, not read on.
        channel.pause();
        await until(() => /pid=\d+/.test(stderr), "the command's pid", 10_000);
        const pid = Number(/pid=(\d+)/.exec(stderr)?.[1]);

        // Read until it has stopped for a second, or it read everything and exited.
        let held = offsetIn(pid, payloadPath) ?? LARGE;
        let stillSince = Date.now();
        const deadline = Date.now() + 20_000;
        while (Date.now() - stillSince < 1_000 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const now = offsetIn(pid, payloadPath) ?? LARGE;
          if (now !== held) {
            held = now;
            stillSince = Date.now();
          }
        }

        const hash = createHash("sha256");
        let received = 0;
        await new Promise<void>((resolve) => {
          channel.on("data", (chunk: Buffer) => {
            received += chunk.length;
            hash.update(chunk);
          });
          channel.once("close", () => resolve());
          channel.resume();
        });

        expect(held).toBeLessThan(LARGE / 4);
        expect(received).toBe(LARGE);
        expect(hash.digest("hex")).toBe(createHash("sha256").update(payload).digest("hex"));
        expect(stderr).toBe(`pid=${String(pid)}\n`);
        expect(code).toBe(0);
      } finally {
        client.end();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);
  },
);

/**
 * Writes the file `$SLNT_DIR/out` to stdout without blocking until stdout stops taking more for a
 * second (the client, the gateway and sealantd's output window are all full, and the pipe holds
 * what sealantd has no credit to read), records how much it wrote, writes `$SLNT_DIR/err` to stderr
 * and exits 0: the command ends with its tail still in sealantd, as one does whose client pauses
 * near the end.
 */
const STALLED_WRITER = `
import os, sys, time
folder = os.environ["SLNT_DIR"]
data = open(folder + "/out", "rb").read()
os.set_blocking(1, False)
written, stalled = 0, None
while written < len(data):
    try:
        written += os.write(1, data[written:written + 65536])
        stalled = None
    except BlockingIOError:
        stalled = stalled or time.monotonic()
        if time.monotonic() - stalled > 1:
            break
        time.sleep(0.01)
open(folder + "/written", "w").write(str(written))
os.set_blocking(1, True)
sys.stderr.buffer.write(open(folder + "/err", "rb").read())
sys.stderr.buffer.flush()
`;
/** More than the client, the gateway and sealantd's output window hold together. */
const TAIL_STDOUT = 32 * 1024 * 1024;
const TAIL_STDERR = 100 * 1024;
/** What the client reads before it pauses. */
const READ_BEFORE_PAUSE = 1024 * 1024;
/** How long the client stays paused after the command exits: past sealantd's old 5 s drain. */
const PAUSE_AFTER_EXIT_MS = 6_500;

/** python3 as this process finds it: sealantd's PATH may not hold it. */
const PYTHON =
  spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim() || "python3";

describe.skipIf(!hasSealantd)("a command that exits while its client is paused", () => {
  it("still sends all of stdout and stderr, and exits 0, once the client reads again", async () => {
    const dir = mkdtempSync(`${tmpdir()}/gateway-exec-tail-`);
    const out = randomBytes(TAIL_STDOUT);
    const err = randomBytes(TAIL_STDERR);
    writeFileSync(`${dir}/out`, out);
    writeFileSync(`${dir}/err`, err);
    writeFileSync(`${dir}/writer.py`, STALLED_WRITER);
    const client = await connected();
    try {
      // `ssh host cmd` with no terminal.
      const channel = await new Promise<ClientChannel>((resolve, reject) => {
        client.exec(
          'echo $$ > "$SLNT_DIR/pid"; exec "$SLNT_PYTHON" -I "$SLNT_DIR/writer.py"',
          { env: { SLNT_DIR: dir, SLNT_PYTHON: PYTHON } },
          (error, opened) => (error === undefined ? resolve(opened) : reject(error)),
        );
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let code: number | null = null;
      let closed = false;
      channel.on("exit", (exitCode: number | null) => (code = exitCode));
      channel.once("close", () => (closed = true));
      channel.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      let read = 0;
      // Until it has read 1 MiB, or the command ended without writing that much.
      await new Promise<void>((resolve) => {
        let paused = false;
        channel.once("close", () => resolve());
        channel.on("data", (chunk: Buffer) => {
          stdout.push(chunk);
          read += chunk.length;
          if (paused || read < READ_BEFORE_PAUSE) return;
          paused = true;
          channel.pause();
          channel.stderr.pause();
          resolve();
        });
      });
      const pidPath = `${dir}/pid`;
      await until(
        () => existsSync(pidPath) && readFileSync(pidPath, "utf8").endsWith("\n"),
        "the command's pid",
      );
      const pid = Number(readFileSync(pidPath, "utf8").trim());

      expect(await goneWithin(pid, 20_000)).toBe(true);
      const written = Number(readFileSync(`${dir}/written`, "utf8"));
      // What had reached the client when the command exited: what it read, and what its paused
      // stream holds unread. The rest is still on the gateway or in sealantd.
      const reachedAtExit = read + channel.readableLength;
      await new Promise((resolve) => setTimeout(resolve, PAUSE_AFTER_EXIT_MS));

      await new Promise<void>((resolve) => {
        channel.once("close", () => resolve());
        if (closed) resolve();
        channel.stderr.resume();
        channel.resume();
      });
      const receivedOut = Buffer.concat(stdout);
      const receivedErr = Buffer.concat(stderr);

      expect(written).toBeGreaterThan(3 * 1024 * 1024);
      expect(reachedAtExit).toBeLessThan(written);
      expect({
        stdout: receivedOut.length,
        stderr: receivedErr.length,
        code,
      }).toEqual({
        stdout: written,
        stderr: TAIL_STDERR,
        code: 0,
      });
      expect(createHash("sha256").update(receivedOut).digest("hex")).toBe(
        createHash("sha256").update(out.subarray(0, written)).digest("hex"),
      );
      expect(createHash("sha256").update(receivedErr).digest("hex")).toBe(
        createHash("sha256").update(err).digest("hex"),
      );
    } finally {
      client.end();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

/**
 * 48 MiB of hex text: past the 32 MiB a terminal session's journal keeps, made of characters a
 * terminal passes through unchanged and that no secret shape sealantd redacts can start with.
 */
const TERMINAL_PAYLOAD = 24 * 1024 * 1024;

describe.skipIf(!hasSealantd || process.platform !== "linux")(
  "a terminal's large output to a client that pauses",
  () => {
    it("arrives whole and exact, with the command held back while the client waits", async () => {
      const dir = mkdtempSync(`${tmpdir()}/gateway-terminal-output-`);
      const textPath = `${dir}/payload.hex`;
      const pidPath = `${dir}/pid`;
      const text = randomBytes(TERMINAL_PAYLOAD).toString("hex");
      writeFileSync(textPath, text);
      const client = await connected();
      try {
        // `ssh -t host cmd`: the markers fence the payload off from anything the login shell
        // prints, and `cat`'s pid goes to a file, since a terminal has no stderr of its own.
        const channel = await new Promise<ClientChannel>((resolve, reject) => {
          client.exec(
            `printf '<<<'; sh -c 'echo $$ > ${pidPath}; exec cat ${textPath}'; printf '>>>'`,
            { pty: { term: "xterm" } },
            (error, opened) => (error === undefined ? resolve(opened) : reject(error)),
          );
        });
        let stderr = "";
        let code: number | null = null;
        channel.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
        channel.on("exit", (exitCode: number | null) => (code = exitCode));
        // The client takes nothing for a while: the command must wait for it, not run on past
        // what the session's journal keeps.
        channel.pause();
        await until(
          () => existsSync(pidPath) && readFileSync(pidPath, "utf8").endsWith("\n"),
          "cat's pid",
          10_000,
        );
        const pid = Number(readFileSync(pidPath, "utf8").trim());

        // Wait until it has stopped reading for two seconds, or read everything and exited.
        let held = offsetIn(pid, textPath) ?? text.length;
        let stillSince = Date.now();
        const deadline = Date.now() + 30_000;
        while (Date.now() - stillSince < 2_000 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const now = offsetIn(pid, textPath) ?? text.length;
          if (now !== held) {
            held = now;
            stillSince = Date.now();
          }
        }

        const chunks: Buffer[] = [];
        await new Promise<void>((resolve) => {
          channel.on("data", (chunk: Buffer) => chunks.push(chunk));
          channel.once("close", () => resolve());
          channel.resume();
        });
        const output = Buffer.concat(chunks).toString("latin1");
        const start = output.indexOf("<<<");
        const end = output.lastIndexOf(">>>");
        const received = start === -1 || end < start ? "" : output.slice(start + 3, end);

        expect({ received: received.length, stderr, code }).toEqual({
          received: text.length,
          stderr: "",
          code: 0,
        });
        expect(createHash("sha256").update(received).digest("hex")).toBe(
          createHash("sha256").update(text).digest("hex"),
        );
        expect(held).toBeLessThan(text.length / 2);
      } finally {
        client.end();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 180_000);
  },
);
