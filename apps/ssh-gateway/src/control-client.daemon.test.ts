import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { Duplex, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { EXEC_ATTACH_STDIN_CAPABILITY } from "@sealant/runtime-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bridgeChannel } from "./bridge-channel.js";
import { ControlClient } from "./control-client.js";

const SEALANTD_BIN =
  process.env["SEALANTD_BIN"] ??
  fileURLToPath(new URL("../../../../sealantd/target/debug/sealantd", import.meta.url));
const hasSealantd = existsSync(SEALANTD_BIN);

if (process.env["REQUIRE_SEALANTD"] === "1" && !hasSealantd) {
  throw new Error(`REQUIRE_SEALANTD=1, and no sealantd at ${SEALANTD_BIN}; set SEALANTD_BIN.`);
}

let stopDaemon: (() => void) | undefined;
let socketPath = "";
let echo: Server;

beforeAll(async () => {
  if (!hasSealantd) return;
  const dir = mkdtempSync(`${tmpdir()}/sealantd-gateway-`);
  socketPath = `${dir}/control.sock`;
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
  echo = createServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
});

afterAll(() => {
  echo?.close();
  stopDaemon?.();
});

describe.skipIf(!hasSealantd)("ControlClient against a real sealantd", () => {
  it("opens a forward labelled with an execution id, unbound, and bridges bytes both ways", async () => {
    const address = echo.address();
    if (typeof address !== "object" || address === null) throw new Error("expected an address");
    const client = ControlClient.fromStream(connect(socketPath));
    try {
      const { result, channel } = await client.openForward(
        "127.0.0.1",
        address.port,
        "exec_gateway",
      );
      expect(result.boundSessionId).toBeUndefined();

      channel.write(new TextEncoder().encode("ssh -L"));
      channel.end();
      let echoed = "";
      for await (const chunk of channel) echoed += new TextDecoder().decode(chunk);
      expect(echoed).toBe("ssh -L");
    } finally {
      client.close();
    }
  });
});

/** OpenSSH's channel-data size: a client piping a file sends it in chunks of this many bytes. */
const SSH_CHUNK = 32 * 1024;

/**
 * Pipe `payload` into `sha256sum` through the bridge, as `ssh host sha256sum < file` does: the
 * client's bytes arrive as 32 KB chunks, then EOF. The command reads only after a second, as
 * `tar -xzf -` falls behind writing files, so the chunks wait in sealantd meanwhile. Answers what
 * the command printed and its exit.
 */
const pipeThroughSha256sum = async (
  client: ControlClient,
  payload: Buffer,
  stdin: "channel" | "requests",
): Promise<{
  readonly output: string;
  readonly exitCode: number | string | undefined;
}> => {
  const exec = await client.execLogin({
    command: "sleep 1; sha256sum",
    env: {},
  });
  const output: Buffer[] = [];
  let exitCode: number | string | undefined;
  const ended = new Promise<void>((resolve) => {
    const sshChannel = Object.assign(
      new Duplex({
        read: () => {},
        write: (chunk: Buffer, _encoding, callback) => {
          output.push(chunk);
          callback();
        },
        final: (callback) => {
          resolve();
          callback();
        },
      }),
      {
        stderr: new Writable({
          write: (_chunk: Buffer, _encoding, callback) => {
            callback();
          },
        }),
        exit: (status: number | string) => {
          exitCode = status;
        },
      },
    );
    bridgeChannel({
      sshChannel,
      channel: exec.channel,
      relayExit: true,
      ...(stdin === "channel"
        ? { clientData: "channel" }
        : {
            clientData: (data: Uint8Array) => client.writeProcessStdin(exec.processId, data),
            onClientEof: () => client.closeProcessStdin(exec.processId),
          }),
    });
    for (let offset = 0; offset < payload.length; offset += SSH_CHUNK) {
      sshChannel.push(payload.subarray(offset, offset + SSH_CHUNK));
    }
    sshChannel.push(null);
  });
  await ended;
  return { output: Buffer.concat(output).toString("utf8"), exitCode };
};

/** Three payloads past what sealantd answers at once as requests: 256 chunks of 32 KB is 8 MB. */
const payloads = () => Array.from({ length: 3 }, () => randomBytes(12 * 1024 * 1024 + 4321));

const sha256 = (payload: Buffer) => `${createHash("sha256").update(payload).digest("hex")}  -\n`;

describe.skipIf(!hasSealantd)("a large stdin piped to an exec through a real sealantd", () => {
  it("arrives whole on the exec's channel, three at once, and its EOF closes stdin", async () => {
    const client = ControlClient.fromStream(connect(socketPath));
    try {
      expect(await client.supports()).toContain(EXEC_ATTACH_STDIN_CAPABILITY);
      const sent = payloads();
      const results = await Promise.all(
        sent.map((payload) => pipeThroughSha256sum(client, payload, "channel")),
      );
      expect(results).toEqual(sent.map((payload) => ({ output: sha256(payload), exitCode: 0 })));
    } finally {
      client.close();
    }
  }, 30_000);

  it("arrives whole as control requests, three at once on one connection, for a sealantd that reads none on the channel", async () => {
    const client = ControlClient.fromStream(connect(socketPath));
    try {
      const sent = payloads();
      const results = await Promise.all(
        sent.map((payload) => pipeThroughSha256sum(client, payload, "requests")),
      );
      expect(results).toEqual(sent.map((payload) => ({ output: sha256(payload), exitCode: 0 })));
    } finally {
      client.close();
    }
  }, 30_000);
});
