import { createServer as createHttpServer } from "node:http";
import { connect, createServer as createNetServer } from "node:net";

/**
 * Stopping the gateway, as a deploy does: it stops accepting at once and closes connections still
 * open at its deadline, rather than waiting until every session ends and the process is killed,
 * and it returns only once each closed connection's run is marked completed.
 */
import { Effect } from "effect";
import ssh2 from "ssh2";
import { describe, expect, it } from "vitest";

import { parseAuthorizedKeys } from "./authorized-keys.js";
import { startSshGatewayServer } from "./gateway-server.js";
import { generateEd25519KeyPair } from "./host-key.js";

const { Client } = ssh2;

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

describe("stopping the gateway", () => {
  it("closes a connection still open at its deadline, and stops within it", async () => {
    const port = await freePort();
    const gateway = await startSshGatewayServer({
      runPrepare: (effect, signal) => Effect.runPromise(effect, { signal }),
      host: "127.0.0.1",
      port,
      hostKey: generateEd25519KeyPair().private,
      allowedClientKeys: [],
      workspaceUsernamePrefix: "ws",
      coreApiBaseUrl: "http://127.0.0.1:1",
      gatewayToken: "gateway-test-token",
      lookupPrincipal: () => Promise.resolve({ kind: "not-found" }),
      shutdownGraceMs: 200,
    });
    // A client that connected and stays: it has seen the server's version line.
    const client = connect(port, "127.0.0.1");
    await new Promise<void>((resolve) => client.once("data", () => resolve()));
    const clientClosed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    client.on("error", () => {});

    const started = Date.now();
    await gateway.stop();
    await clientClosed;

    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

/**
 * A stand-in API that records the run calls the gateway makes; it answers a run's completion only
 * after `completionDelayMs`, as an API under load or restarting does.
 */
const runApi = async (completionDelayMs: number) => {
  const calls: string[] = [];
  const server = createHttpServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    request.on("end", () => {
      const reply = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (request.url === "/v1/workspaces/wks_stop/ssh-target") {
        reply(200, {
          workspaceId: "wks_stop",
          attemptId: "run_1",
          runtime: {
            adapter: "docker",
            resourceId: "container-1",
            reference: "container-1",
            status: "ready",
            // No daemon answers: the channel fails, and the run is still recorded.
            endpoint: "unix:///nonexistent/sealant-shutdown-test.sock",
          },
          sessionUser: null,
        });
        return;
      }
      if (request.method === "POST" && request.url === "/v1/runs") {
        calls.push("created");
        reply(201, { runId: "run_ssh_1" });
        return;
      }
      if (request.method === "PATCH" && request.url === "/v1/runs/run_ssh_1") {
        const status: unknown = JSON.parse(raw).status;
        if (status !== "completed") {
          calls.push(String(status));
          reply(200, {});
          return;
        }
        setTimeout(() => {
          calls.push("completed");
          reply(200, {});
        }, completionDelayMs);
        return;
      }
      reply(404, { message: "not here" });
    });
  });
  const port = await freePort();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    calls,
    baseUrl: `http://127.0.0.1:${String(port)}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

describe("stopping the gateway with a person's SSH connection open", () => {
  it("returns only once that connection's run is marked completed", async () => {
    const api = await runApi(400);
    const person = generateEd25519KeyPair();
    const port = await freePort();
    const gateway = await startSshGatewayServer({
      runPrepare: (effect, signal) => Effect.runPromise(effect, { signal }),
      host: "127.0.0.1",
      port,
      hostKey: generateEd25519KeyPair().private,
      allowedClientKeys: parseAuthorizedKeys(`${person.public.trim()} usr_alice`),
      workspaceUsernamePrefix: "ws",
      coreApiBaseUrl: api.baseUrl,
      gatewayToken: "gateway-test-token",
      lookupPrincipal: () => Promise.resolve({ kind: "not-found" }),
      shutdownGraceMs: 200,
    });
    const client = new Client();
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("ready", () => resolve());
        client.once("error", reject);
        client.connect({
          host: "127.0.0.1",
          port,
          username: "ws-wks_stop",
          privateKey: person.private,
        });
      });
      client.on("error", () => undefined);
      // A channel starts the connection's run; the command itself fails (no daemon).
      await new Promise<void>((resolve) => {
        client.exec("true", (error, channel) => {
          if (error !== undefined) {
            resolve();
            return;
          }
          channel.on("data", () => undefined);
          channel.stderr.on("data", () => undefined);
          channel.on("close", () => resolve());
        });
      });
      expect(api.calls).toEqual(["created", "running"]);

      // The deploy stops the gateway while the person is still connected.
      await gateway.stop();

      expect(api.calls).toEqual(["created", "running", "completed"]);
    } finally {
      client.end();
      await api.close();
    }
  });
});
