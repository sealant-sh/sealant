/**
 * The gateway's entrypoint: refused settings or host key material exit 78 through the same
 * `observedMain` and teardown `index.ts` runs, and a running gateway process stops on SIGTERM and
 * SIGINT, closing its listener before it exits.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "@effect/vitest";
import { observedMain } from "@sealant/observability";
import { ConfigProvider, Effect, Exit, Layer, Runtime } from "effect";

import { SshGatewayConfigError, SshGatewayLayer } from "./gateway-layer.js";

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const tsxLoader = createRequire(import.meta.url).resolve("tsx");

const directory = mkdtempSync(join(tmpdir(), "sealant-ssh-gateway-entry-"));
afterAll(() => rmSync(directory, { force: true, recursive: true }));

/** What `index.ts` runs, with `env` as the whole environment, and the exit code it would set. */
const launchExitCode = (env: Record<string, string>) =>
  Effect.gen(function* () {
    const ended = yield* Effect.exit(
      Layer.launch(
        SshGatewayLayer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))),
      ).pipe(observedMain),
    );
    const codes: Array<number> = [];
    Runtime.defaultTeardown(ended, (code) => codes.push(code));
    return codes;
  });

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = address === null || typeof address === "string" ? undefined : address.port;
      probe.close(() => {
        if (port === undefined) reject(new Error("no port"));
        else resolve(port);
      });
    });
  });

/** Whether something accepts a TCP connection on `port`. */
const accepts = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const waitFor = async (check: () => Promise<boolean>, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};

/** The gateway as a process, on `port`, with a host key it generates in its own directory. */
const startGateway = (name: string, port: number) => {
  const keys = join(directory, name);
  const output: Array<string> = [];
  // Spawn node directly with the tsx loader (not the tsx CLI wrapper) so signals reach
  // NodeRuntime.runMain in this exact process rather than being intercepted by a parent wrapper.
  const child = spawn(process.execPath, ["--import", tsxLoader, "src/index.ts"], {
    cwd: appRoot,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? directory,
      WORKSPACE_SSH_GATEWAY_TOKEN: "gateway-token",
      SSH_GATEWAY_HOST_KEY_AUTOGENERATE: "true",
      SSH_GATEWAY_HOST_KEY_PATH: join(keys, "host_key"),
      SSH_GATEWAY_ALLOWED_KEYS_FILE: join(keys, "authorized_keys"),
      SSH_GATEWAY_HOST: "127.0.0.1",
      SSH_GATEWAY_PORT: String(port),
      CORE_API_BASE_URL: "http://127.0.0.1:1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  return { child, exited, output };
};

describe("the SSH gateway's entrypoint", () => {
  it.effect("exits 78 when its settings are refused", () =>
    Effect.gen(function* () {
      // No WORKSPACE_SSH_GATEWAY_TOKEN, and a host key file that does not exist.
      const codes = yield* launchExitCode({
        SSH_GATEWAY_HOST_KEY_PATH: join(directory, "missing", "host_key"),
      });
      expect(codes).toEqual([78]);
    }),
  );

  it.effect("exits 78 when its host key cannot be provisioned", () =>
    Effect.gen(function* () {
      // The key's directory would have to be created under a regular file.
      const blocker = join(directory, "not-a-directory");
      writeFileSync(blocker, "");
      const env = {
        WORKSPACE_SSH_GATEWAY_TOKEN: "gateway-token",
        SSH_GATEWAY_HOST_KEY_AUTOGENERATE: "true",
        SSH_GATEWAY_HOST_KEY_PATH: join(blocker, "keys", "host_key"),
      };
      const built = yield* Effect.exit(
        Layer.build(
          SshGatewayLayer.pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
          ),
        ).pipe(Effect.scoped),
      );
      expect(Exit.isFailure(built)).toBe(true);
      const reason = Exit.isFailure(built) ? built.cause.reasons[0] : undefined;
      const failure = reason !== undefined && "error" in reason ? reason.error : undefined;
      expect(failure).toBeInstanceOf(SshGatewayConfigError);
      expect(yield* launchExitCode(env)).toEqual([78]);
    }),
  );

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`stops listening and exits on ${signal}`, { timeout: 30_000 }, async () => {
      const port = await freePort();
      const gateway = startGateway(signal, port);
      try {
        const listening = await waitFor(() => accepts(port), 20_000);
        expect(listening, gateway.output.join("")).toBe(true);
        gateway.child.kill(signal);
        // `runMain` ends an interrupted program with 130, after every finalizer has run.
        const { code } = await gateway.exited;
        expect(code, gateway.output.join("")).toBe(130);
        expect(await accepts(port)).toBe(false);
        expect(gateway.output.join("")).toContain("SSH gateway stopping");
      } finally {
        gateway.child.kill("SIGKILL");
      }
    });
  }
});
