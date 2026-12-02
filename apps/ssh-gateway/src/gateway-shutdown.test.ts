/**
 * Stopping the gateway, as a deploy does: it stops accepting at once and closes connections still
 * open at its deadline, rather than waiting until every session ends and the process is killed.
 */
import { connect, createServer as createNetServer } from "node:net";

import { describe, expect, it } from "vitest";

import { startSshGatewayServer } from "./gateway-server.js";
import { generateEd25519KeyPair } from "./host-key.js";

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
