/**
 * Running the `docker` CLI: the command runner, the `docker events` stream, the runtime catalog, and the
 * call signal that kills a lifecycle call's commands when its fiber is interrupted.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import { Effect } from "effect";

import { childProcessEnv } from "../../child-process-env.js";
import { type RuntimeAdapterError, adapterTry } from "../runtime-call.js";
import { createAdapterError } from "./errors.js";
import type {
  DockerCommandRunner,
  DockerEventStreamOpener,
  DockerRuntimeCatalog,
} from "./types.js";

export const execFileAsync = promisify(execFile);

/**
 * The signal of the lifecycle call (`stop`, `inspect`, `recover`, `parkRetained`, `locate`) that a
 * `docker` command runs for: every command the call starts, in whichever helper, is killed once
 * its calling fiber is interrupted (`dockerCall`). A launch runs under none: its failure path must
 * still remove what it made after its caller has gone.
 */
export const callSignal = new AsyncLocalStorage<AbortSignal>();

/** `run`, its commands killed when the current call's signal aborts as well as their own. */
export const underCallSignal =
  (run: DockerCommandRunner): DockerCommandRunner =>
  (command, args, options) => {
    const call = callSignal.getStore();
    if (call === undefined)
      return options === undefined ? run(command, args) : run(command, args, options);
    const signal = options?.signal === undefined ? call : AbortSignal.any([call, options.signal]);
    return run(command, args, { ...options, signal });
  };

/** `work`, with every `docker` command it starts under `signal`. */
export const withCallSignal = async <A>(
  signal: AbortSignal | undefined,
  work: () => Promise<A>,
): Promise<A> => {
  if (signal === undefined) return work();
  signal.throwIfAborted();
  return callSignal.run(signal, work);
};

/** A lifecycle call's `docker` work, every command it starts killed when its fiber is interrupted. */
export const dockerCall = <A>(work: () => Promise<A>): Effect.Effect<A, RuntimeAdapterError> =>
  adapterTry((signal) => withCallSignal(signal, work));

/** A launch's `docker` work: run to its end, so its failure path can remove what it made. */
export const launchStep = <A>(work: () => Promise<A>): Effect.Effect<A, RuntimeAdapterError> =>
  adapterTry(() => work());

export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** The `docker` CLI against one socket, its output buffered (10 MB at most). */
export const createDockerCommandRunner = (dockerSocketPath: string): DockerCommandRunner => {
  return async (command, args, options) => {
    const pendingResult = execFileAsync(command, args, {
      maxBuffer: 1024 * 1024 * 10,
      ...(options?.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
      env: childProcessEnv({ set: { DOCKER_HOST: `unix://${dockerSocketPath}` } }),
    });

    // promisify(execFile) exposes the spawned child on the returned promise; write the payload to
    // its stdin so the content never appears in argv.
    if (options?.input !== undefined) {
      const stdin = pendingResult.child.stdin;

      if (stdin !== null && stdin !== undefined) {
        // If the child already exited (e.g. the image lacks `base64`), writing to the closed pipe
        // emits an EPIPE 'error' on stdin; with no listener that throws as an uncaught exception
        // and crashes the worker. Swallow it here — the real failure still surfaces via the
        // awaited non-zero exit / stderr below.
        stdin.on("error", () => {});
        stdin.end(options.input);
      }
    }

    const result = await pendingResult;

    return {
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
};

/** The live `docker events` stream against `dockerSocketPath`, reconnected by its caller. */
export const createDefaultEventStreamOpener = (
  dockerSocketPath: string,
): DockerEventStreamOpener => {
  return ({ args, onLine, onEnd }) => {
    const child = spawn("docker", [...args], {
      env: childProcessEnv({ set: { DOCKER_HOST: `unix://${dockerSocketPath}` } }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let ended = false;
    const end = (error: unknown): void => {
      if (ended) return;
      ended = true;
      onEnd(error);
    };
    let stderr = "";
    if (child.stdout !== null) {
      createInterface({ input: child.stdout }).on("line", onLine);
    }
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-4096);
    });
    child.on("error", (error) => end(error));
    child.on("close", (code) => {
      end(
        code === 0 || code === null
          ? undefined
          : new Error(`docker events exited with ${code}: ${stderr.trim()}`),
      );
    });
    return {
      kill: () => {
        child.kill();
      },
    };
  };
};

export const loadRuntimeCatalogFromDockerSocket = async (
  dockerSocketPath: string,
): Promise<DockerRuntimeCatalog> => {
  const body = await new Promise<string>((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath: dockerSocketPath,
        path: "/info",
        method: "GET",
      },
      (response) => {
        if (response.statusCode === undefined) {
          reject(createAdapterError("adapter-unavailable", "Docker info returned no status code."));
          return;
        }

        let responseBody = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          responseBody += chunk;
        });
        response.on("end", () => {
          if (response.statusCode !== 200) {
            reject(
              createAdapterError(
                "adapter-unavailable",
                `Docker info request failed with status ${response.statusCode}.`,
              ),
            );
            return;
          }

          resolve(responseBody);
        });
      },
    );

    request.on("error", (error) => {
      reject(
        createAdapterError(
          "adapter-unavailable",
          `Docker info request failed on socket '${dockerSocketPath}': ${error.message}`,
        ),
      );
    });
    request.end();
  });

  let parsedInfo: unknown;
  try {
    parsedInfo = JSON.parse(body);
  } catch {
    throw createAdapterError("adapter-unavailable", "Docker info returned invalid JSON.");
  }

  const info =
    typeof parsedInfo === "object" && parsedInfo !== null
      ? (parsedInfo as { DefaultRuntime?: unknown; Runtimes?: unknown })
      : undefined;
  const runtimes =
    info !== undefined && typeof info.Runtimes === "object" && info.Runtimes !== null
      ? new Set(Object.keys(info.Runtimes))
      : new Set<string>();
  const defaultRuntime = typeof info?.DefaultRuntime === "string" ? info.DefaultRuntime : undefined;

  return {
    ...(defaultRuntime === undefined ? {} : { defaultRuntime }),
    runtimes,
  };
};
