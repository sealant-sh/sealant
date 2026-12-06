import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import {
  connect,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";

import { fromBinary, type MessageInitShape } from "@bufbuild/protobuf";
import {
  ClientMessageSchema,
  type CommandResultSchema,
  create,
  encodeFrame,
  encodeServer,
  ServerMessageSchema,
} from "@sealant/runtime-protocol";
/**
 * Terminals over the gateway against a stand-in daemon and API: a client that vanishes is let go,
 * a session whose stream sealantd ends with an error is closed rather than left running, and a
 * terminal resized while it opens gets the new size. The daemon records what the gateway asks of
 * it, and holds its answer to `attachSession` until the test lets it go.
 */
import { Effect } from "effect";
import ssh2, { type ClientChannel } from "ssh2";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { parseAuthorizedKeys } from "./authorized-keys.js";
import { startSshGatewayServer } from "./gateway-server.js";
import { generateEd25519KeyPair } from "./host-key.js";

const { Client } = ssh2;
type SshClient = InstanceType<typeof Client>;

const WORKSPACE_ID = "wks_sessions";
const KEEPALIVE_MS = 100;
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

/** What the stand-in daemon was asked, by command, in order. */
let asked: string[] = [];
/** The sizes `resizePty` asked for. */
let resizes: Array<{ readonly cols: number; readonly rows: number }> = [];
/** Whether `attachSession` waits for the test before answering. */
let holdAttach = false;
/** Answers the held `attachSession`. */
let answerAttach: (() => void) | undefined;
/** Sends a frame on the attached terminal's channel. */
let endTerminal: ((error: string) => void) | undefined;

const send = (
  socket: Socket,
  message: Parameters<typeof create<typeof ServerMessageSchema>>[1],
) => {
  socket.write(encodeFrame(encodeServer(create(ServerMessageSchema, message))));
};

const respond = (
  socket: Socket,
  requestId: string,
  result: MessageInitShape<typeof CommandResultSchema>,
) => {
  send(socket, {
    message: {
      case: "response",
      value: {
        schemaVersion: 1,
        requestId,
        outcome: { outcome: { case: "ok", value: result } },
      },
    },
  });
};

/** A control connection to the stand-in daemon: length-prefixed `ClientMessage`s in. */
const serveControl = (socket: Socket) => {
  let pending = Buffer.alloc(0);
  socket.on("error", () => undefined);
  socket.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE(0)) {
      const length = pending.readUInt32BE(0);
      const message = fromBinary(ClientMessageSchema, pending.subarray(4, 4 + length));
      pending = pending.subarray(4 + length);
      if (message.message.case !== "request") continue;
      const { requestId, command } = message.message.value;
      const kind = command?.command.case ?? "none";
      asked.push(kind);
      if (kind === "runtimeGetCapabilities") {
        respond(socket, requestId, {
          result: {
            case: "capabilities",
            value: { supports: ["events.mute.v1"] },
          },
        });
      } else if (kind === "openSession") {
        respond(socket, requestId, {
          result: {
            case: "sessionOpened",
            value: { sessionId: "sess-1", processId: "proc-1", pid: 100 },
          },
        });
      } else if (kind === "attachSession") {
        const attach = () => {
          respond(socket, requestId, {
            result: { case: "streamAttached", value: { channelId: "pty-1" } },
          });
          endTerminal = (error) => {
            send(socket, {
              message: {
                case: "stream",
                value: {
                  channelId: "pty-1",
                  seq: 0n,
                  payload: { case: "end", value: { error } },
                },
              },
            });
          };
        };
        if (holdAttach) answerAttach = attach;
        else attach();
      } else {
        if (command?.command.case === "resizePty") {
          resizes.push({
            cols: command.command.value.cols,
            rows: command.command.value.rows,
          });
        }
        respond(socket, requestId, { result: { case: "accepted", value: {} } });
      }
    }
  });
};

let dir = "";
let daemon: NetServer | undefined;
let api: Server | undefined;
let gateway: { stop: () => Promise<void> } | undefined;
let gatewayPort = 0;

beforeAll(async () => {
  dir = mkdtempSync(`${tmpdir()}/gateway-sessions-`);
  const socketPath = `${dir}/control.sock`;
  daemon = createNetServer(serveControl);
  await new Promise<void>((resolve) => daemon?.listen(socketPath, resolve));

  api = createHttpServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(request.url === `/v1/workspaces/${WORKSPACE_ID}/ssh-target` ? 200 : 503, {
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
            endpoint: `unix://${socketPath}`,
          },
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
    finishRunsGraceMs: 1_000,
    keepaliveIntervalMs: KEEPALIVE_MS,
  });
});

afterAll(async () => {
  await gateway?.stop().catch(() => undefined);
  await new Promise<void>((resolve) =>
    api === undefined ? resolve() : api.close(() => resolve()),
  );
  await new Promise<void>((resolve) =>
    daemon === undefined ? resolve() : daemon.close(() => resolve()),
  );
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  asked = [];
  resizes = [];
  holdAttach = false;
  answerAttach = undefined;
  endTerminal = undefined;
});

const until = async (condition: () => boolean, what: string, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const connected = (port = gatewayPort) =>
  new Promise<SshClient>((resolve, reject) => {
    const client = new Client();
    client.once("ready", () => resolve(client));
    client.once("error", reject);
    client.connect({
      host: "127.0.0.1",
      port,
      username: `ws-${WORKSPACE_ID}`,
      privateKey: person.private,
    });
  });

const shell = (client: SshClient) =>
  new Promise<ClientChannel>((resolve, reject) => {
    client.shell({ cols: 80, rows: 24, term: "xterm" }, (error, channel) => {
      if (error === undefined) resolve(channel);
      else reject(error);
    });
  });

describe("a terminal resized while it opens", () => {
  it("gets the new size once it is open", async () => {
    holdAttach = true;
    const client = await connected();
    try {
      const channel = await shell(client);
      await until(() => answerAttach !== undefined, "the gateway to attach to the session");

      channel.setWindow(50, 132, 0, 0);
      // The resize has no reply: give it time to reach the gateway before the attach answers.
      await new Promise((resolve) => setTimeout(resolve, 100));
      answerAttach?.();

      await until(() => resizes.length > 0, "the terminal's resize");
      expect(resizes).toEqual([{ cols: 132, rows: 50 }]);
    } finally {
      client.end();
    }
  });
});

describe("a terminal whose stream sealantd ends with an error", () => {
  it("has its session closed once the client lets the channel go", async () => {
    const client = await connected();
    try {
      const channel = await shell(client);
      await until(() => endTerminal !== undefined, "the gateway to attach to the session");
      const exit = new Promise<unknown>((resolve) => channel.once("exit", resolve));
      channel.resume();

      endTerminal?.("output attachment fell behind the retained journal; attach again");

      expect(await exit).toBe(1);
      await until(() => asked.includes("closeSession"), "the session's close");
    } finally {
      client.end();
    }
  });
});

describe("a client that vanishes", () => {
  it("has its connection ended once it misses its keepalives", async () => {
    // Between the client and the gateway: forwards both ways until the client "vanishes", then
    // drops everything, as a laptop that went to sleep would.
    let vanished = false;
    let gatewaySide: Socket | undefined;
    const proxy = createNetServer((clientSide) => {
      const upstream = connect(gatewayPort, "127.0.0.1");
      gatewaySide = upstream;
      clientSide.on("error", () => undefined);
      upstream.on("error", () => undefined);
      clientSide.on("data", (data: Buffer) => {
        if (!vanished) upstream.write(data);
      });
      upstream.on("data", (data: Buffer) => {
        if (!vanished) clientSide.write(data);
      });
    });
    const proxyPort = await freePort();
    await new Promise<void>((resolve) => proxy.listen(proxyPort, "127.0.0.1", resolve));
    const client = await connected(proxyPort);
    client.on("error", () => undefined);
    try {
      const ended = new Promise<void>((resolve) => gatewaySide?.once("end", () => resolve()));
      vanished = true;

      await expect(
        Promise.race([
          ended.then(() => "ended"),
          new Promise((resolve) => setTimeout(() => resolve("still open"), KEEPALIVE_MS * 20)),
        ]),
      ).resolves.toBe("ended");
    } finally {
      client.destroy();
      gatewaySide?.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});
