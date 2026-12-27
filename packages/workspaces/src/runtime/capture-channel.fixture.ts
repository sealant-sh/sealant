/**
 * A capture session channel for the Docker e2e specs (sealantd ADR-0015's wire): `plan.get`,
 * `upload.urls`, `capture.register`, `lease.heartbeat`, `change.summary`, and object PUT/GET, all
 * in memory, so a real daemon can capture from one executor and restore into the next. A session can
 * hold repositories (sealantd ADR-0016): each is a chain of its own under its own worktree id.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import {
  planReadsRepositories,
  planRepositoriesSchema,
  type PlanRepository,
} from "@sealant/api-contracts/capture-plan";
import { Schema } from "effect";

const planGetRequestSchema = Schema.StructWithRest(
  Schema.Struct({
    manifest_format: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    manifest_features: Schema.optional(Schema.Array(Schema.String)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

const uploadUrlsRequestSchema = Schema.StructWithRest(
  Schema.Struct({
    worktree_id: Schema.String,
    epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    keys: Schema.Array(Schema.String),
    sizes: Schema.optional(
      Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

const registerRequestSchema = Schema.StructWithRest(
  Schema.Struct({
    worktree_id: Schema.String,
    epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    n: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    parent: Schema.NullOr(Schema.String),
    capture_id: Schema.String,
    manifest_key: Schema.String,
    manifest: Schema.Unknown,
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

interface CaptureHead {
  readonly n: number;
  readonly capture_id: string;
  readonly manifest_key: string;
  readonly manifest: unknown;
}

/** One worktree's chain and lease. */
interface CaptureChain {
  head: CaptureHead | undefined;
  epoch: number;
}

/** A repository of the session, and its chain. */
export interface CaptureChannelRepository extends CaptureChain {
  readonly worktreeId: string;
  readonly name: string;
  readonly path: string;
  readonly existing: PlanRepository["existing"];
  readonly remotes?: PlanRepository["remotes"];
}

export interface CaptureChannelState extends CaptureChain {
  readonly objects: Map<string, Buffer>;
  readonly errors: Array<unknown>;
  /** The session's repositories, answered on every plan from now on to a daemon that reads them. */
  repositories: ReadonlyArray<CaptureChannelRepository>;
  planRequests: number;
  executor: string | undefined;
}

export interface CaptureChannel {
  readonly endpoint: string;
  readonly state: CaptureChannelState;
  readonly close: () => Promise<void>;
}

const readBody = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Array<Uint8Array> = [];
  for await (const chunk of request) {
    if (typeof chunk === "string") {
      chunks.push(Buffer.from(chunk));
    } else if (chunk instanceof Uint8Array) {
      chunks.push(chunk);
    } else {
      throw new Error("Capture channel received a non-byte request body.");
    }
  }
  return Buffer.concat(chunks);
};

const readJsonBody = async (request: IncomingMessage): Promise<unknown> => {
  const body = await readBody(request);
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    return parsed;
  } catch (cause) {
    throw new Error("Capture channel received invalid JSON.", { cause });
  }
};

const writeJson = (response: ServerResponse, status: number, value: unknown): void => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
};

export const startCaptureChannel = async (options: {
  /** The session credential the daemon must present. */
  readonly token: string;
  /** The worktree every plan answer names. */
  readonly worktreeId: string;
  /** The host the endpoint and object URLs name; `127.0.0.1` when absent. */
  readonly advertiseHost?: string;
  readonly executor?: string;
}): Promise<CaptureChannel> => {
  const state: CaptureChannelState = {
    objects: new Map(),
    errors: [],
    repositories: [],
    head: undefined,
    planRequests: 0,
    epoch: 1,
    executor: options.executor,
  };
  let endpoint: string | undefined;

  /** The chain a call names; `undefined` for a worktree that is not the session's. */
  const chainOf = (worktreeId: string): CaptureChain | undefined =>
    worktreeId === options.worktreeId
      ? state
      : state.repositories.find((repository) => repository.worktreeId === worktreeId);

  const objectUrl = (key: string): string => {
    if (endpoint === undefined) {
      throw new Error("Capture channel URL requested before the server started.");
    }
    return `${endpoint}/objects/${Buffer.from(key).toString("base64url")}`;
  };

  const handleRequest = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://capture-channel.invalid");
    const authorization = request.headers.authorization;
    if (authorization !== `Bearer ${options.token}` && !url.pathname.startsWith("/objects/")) {
      writeJson(response, 401, { reason: "unauthorized" });
      return;
    }

    if (url.pathname.startsWith("/objects/")) {
      const encodedKey = url.pathname.slice("/objects/".length);
      const key = Buffer.from(encodedKey, "base64url").toString("utf8");
      if (request.method === "PUT") {
        state.objects.set(key, await readBody(request));
        response.writeHead(200);
        response.end();
        return;
      }
      if (request.method === "GET") {
        const object = state.objects.get(key);
        if (object === undefined) {
          response.writeHead(404);
          response.end();
          return;
        }
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.end(object);
        return;
      }
      response.writeHead(405);
      response.end();
      return;
    }

    if (request.method !== "POST") {
      response.writeHead(405);
      response.end();
      return;
    }

    switch (url.pathname) {
      case "/plan.get": {
        state.planRequests += 1;
        // An in-memory store keeps every object as shipped, so it reads every manifest feature and
        // section format the daemon does: answered as asked. A daemon refuses to admit user code
        // over a store that reads less than it writes.
        const asked = Schema.decodeUnknownSync(planGetRequestSchema)(await readJsonBody(request));
        const getUrls = Object.fromEntries(
          Array.from(state.objects.keys(), (key) => [key, objectUrl(key)] as const),
        );
        writeJson(response, 200, {
          worktree_id: options.worktreeId,
          epoch: state.epoch,
          ...(state.executor === undefined ? {} : { executor: state.executor }),
          head: state.head ?? null,
          get_urls: getUrls,
          ...(asked.manifest_format === undefined
            ? {}
            : { manifest_format: asked.manifest_format }),
          ...(asked.manifest_features === undefined
            ? {}
            : { manifest_features: asked.manifest_features }),
          ...(state.repositories.length === 0 || !planReadsRepositories(asked)
            ? {}
            : Schema.decodeUnknownSync(planRepositoriesSchema)({
                repositories: state.repositories.map((repository) => ({
                  name: repository.name,
                  path: repository.path,
                  worktree_id: repository.worktreeId,
                  epoch: repository.epoch,
                  head: repository.head ?? null,
                  get_urls: getUrls,
                  existing: repository.existing,
                  ...(repository.remotes === undefined ? {} : { remotes: repository.remotes }),
                })),
              })),
        });
        return;
      }
      case "/upload.urls": {
        const parsed = Schema.decodeUnknownSync(uploadUrlsRequestSchema)(
          await readJsonBody(request),
        );
        if (chainOf(parsed.worktree_id) === undefined) {
          writeJson(response, 409, { reason: "wrong-worktree" });
          return;
        }
        writeJson(response, 200, {
          urls: Object.fromEntries(parsed.keys.map((key) => [key, objectUrl(key)])),
          multipart: {},
        });
        return;
      }
      case "/capture.register": {
        const parsed = Schema.decodeUnknownSync(registerRequestSchema)(await readJsonBody(request));
        const chain = chainOf(parsed.worktree_id);
        if (chain === undefined) {
          writeJson(response, 409, { reason: "wrong-worktree" });
          return;
        }
        chain.head = {
          n: parsed.n,
          capture_id: parsed.capture_id,
          manifest_key: parsed.manifest_key,
          manifest: parsed.manifest,
        };
        const seal = Schema.decodeUnknownSync(
          Schema.Struct({
            final_seal: Schema.optional(
              Schema.Struct({
                complete: Schema.Boolean,
                epoch: Schema.Finite,
                executor: Schema.String,
              }),
            ),
          }),
        )(parsed.manifest).final_seal;
        const recorded =
          seal?.complete === true && seal.epoch === chain.epoch && seal.executor === state.executor;
        writeJson(response, 200, {
          ...(seal === undefined
            ? {}
            : {
                seal: recorded ? { state: "recorded" } : { state: "refused", reason: "executor" },
              }),
          head_n: parsed.n,
          head_capture_id: parsed.capture_id,
        });
        return;
      }
      case "/lease.heartbeat": {
        await readJsonBody(request);
        writeJson(response, 200, { expires_in_secs: 300 });
        return;
      }
      case "/change.summary": {
        await readJsonBody(request);
        writeJson(response, 200, {});
        return;
      }
      default: {
        response.writeHead(404);
        response.end();
      }
    }
  };

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error: unknown) => {
      state.errors.push(error);
      if (!response.headersSent) {
        writeJson(response, 500, { reason: "capture-channel-test-error" });
      } else {
        response.destroy(error instanceof Error ? error : undefined);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Capture channel did not bind a TCP port.");
  }
  endpoint = `http://${options.advertiseHost ?? "127.0.0.1"}:${address.port}`;

  return {
    endpoint,
    state,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      }),
  };
};
