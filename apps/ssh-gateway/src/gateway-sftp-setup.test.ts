import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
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
 * An SFTP channel the client closes while the gateway is still setting it up, on a connection
 * that stays open (an OpenSSH ControlMaster, VS Code's): the gateway closes the workspace's side
 * once it opens, rather than leave an sftp-server running until the whole connection closes. The
 * API and the daemon are stand-ins; the daemon holds its answer to `openSftp` until the test lets
 * it go, and records what the gateway asks of it.
 */
import { Effect } from "effect";
import ssh2 from "ssh2";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseAuthorizedKeys } from "./authorized-keys.js";
import { startSshGatewayServer } from "./gateway-server.js";
import { generateEd25519KeyPair } from "./host-key.js";

const { Client } = ssh2;
type SshClient = InstanceType<typeof Client>;
type ClientChannel = Parameters<Parameters<SshClient["subsys"]>[1]>[1];

const WORKSPACE_ID = "wks_sftp_setup";
const SFTP_CHANNEL = "sftp-1";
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
const asked: string[] = [];
/** Answers `openSftp`, once the test lets it. */
let answerOpenSftp: (() => void) | undefined;

const respond = (
  socket: Socket,
  requestId: string,
  result: MessageInitShape<typeof CommandResultSchema>,
) => {
  socket.write(
    encodeFrame(
      encodeServer(
        create(ServerMessageSchema, {
          message: {
            case: "response",
            value: {
              schemaVersion: 1,
              requestId,
              outcome: { outcome: { case: "ok", value: result } },
            },
          },
        }),
      ),
    ),
  );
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
          result: { case: "capabilities", value: { supports: ["events.mute.v1"] } },
        });
      } else if (kind === "openSftp") {
        answerOpenSftp = () => {
          respond(socket, requestId, {
            result: { case: "sftpOpened", value: { channelId: SFTP_CHANNEL } },
          });
        };
      } else {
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
  dir = mkdtempSync(`${tmpdir()}/gateway-sftp-setup-`);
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

const until = async (condition: () => boolean, what: string, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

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

describe("an SFTP channel closed while it is being set up", () => {
  it("has the workspace's side closed once it opens, while the connection stays", async () => {
    const client = await connected();
    try {
      const channel = await new Promise<ClientChannel>((resolve, reject) => {
        client.subsys("sftp", (error, opened) =>
          error === undefined ? resolve(opened) : reject(error),
        );
      });
      await until(() => answerOpenSftp !== undefined, "the gateway to ask for SFTP");
      // The channel closes once its output has been read to its end too.
      const closed = new Promise<void>((resolve) => channel.once("close", resolve));
      channel.resume();
      channel.close();
      await closed;

      answerOpenSftp?.();

      await until(() => asked.includes("closeSftp"), "the SFTP channel's close").catch(
        () => undefined,
      );
      expect(asked).toContain("closeSftp");
    } finally {
      client.end();
    }
  });
});
