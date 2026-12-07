/**
 * Derive the reachable sealantd control target for a persisted runtime instance, then drive a real
 * control session through `SealantRuntime`.
 *
 * Two layers live here:
 *
 *   1. Pure target derivation (`sealantTargetForDockerContainer` /
 *      `sealantTargetForRuntimeInstance`). Docker: prefers the persisted `unix://` endpoint and
 *      falls back to the container `resourceId` plus docker-exec. Kubernetes: the persisted
 *      `wss://` endpoint plus the caller's client TLS material. No I/O, fully unit testable.
 *
 *   2. A worker-consumable Effect helper (`execInWorkspace`). This is the realistic "what a worker
 *      calls" API: hand it a target + a command, get back decoded stdout + the exit code. It owns the
 *      `Scope` (so the transport/client are torn down on completion), runs the process through
 *      `SealantSession.exec`, and drains the telemetry `Stream` — accumulating STDOUT `ioChunk`
 *      bytes — until `processExited`.
 */
import type { Duplex } from "node:stream";

import { StreamKind } from "@sealant/runtime-client";
import type { EventEnvelope } from "@sealant/runtime-protocol";
import type { RuntimeAdapterId } from "@sealant/validators";
import { Duration, Effect, Redacted, Schema, type Scope, Stream } from "effect";

import {
  formatPairedNodeEndpoint,
  parsePairedNodeEndpoint,
  parsePairedNodeResourceId,
  type PairedNodeOwnerResolver,
} from "../runtime/paired-node/service.js";
import {
  ConnectMaterialError,
  SealantRuntime,
  type SealantError,
  type SealantTarget,
  type SealantWebSocketClientTls,
  type WebSocketConnectMaterial,
} from "./runtime/service.js";

/** Default control socket path the workspace entrypoint launches sealantd on (matches boot.ts). */
export const DEFAULT_CONTROL_SOCKET_PATH = "/run/sealant/control.sock";

/**
 * Minimal projection of the persisted `WorkspaceRuntimeInstance` row this seam needs. Declared
 * structurally (rather than importing the drizzle row type) so the pure helper stays dependency-light
 * and trivially unit-testable; the real `WorkspaceRuntimeInstance` from `@sealant/db` is assignable to
 * it (`adapter` and `resourceId` are both nullable on the row).
 */
export interface RuntimeInstanceTargetSource {
  readonly runId?: string;
  readonly ownerUserId?: string | null;
  readonly adapter: RuntimeAdapterId | null;
  readonly resourceId: string | null;
  readonly endpoint: string | null;
}

/** How a consumer reaches each runtime family; everything optional so Docker needs nothing. */
export interface SealantTargetDerivationOptions {
  /**
   * Fresh control material for one connection to a Boat run (`BoatControlMaterial`): the process's
   * own Boat client asks Boat for hosted access each time. Without it a boat instance yields no
   * target.
   */
  readonly boatConnectMaterial?: (
    runId: string,
    sandboxId: string,
  ) => Effect.Effect<WebSocketConnectMaterial, ConnectMaterialError>;
  /**
   * A Boat run whose row records no control endpoint still yields a target. For the worker's own
   * drains only: a launch that failed, or whose worker was lost, before its control URL was known
   * left a VM whose daemon may be up, and its FINAL flush is what a stop is there to ask for. The
   * connect material supplies the URL of every connection (`WebSocketConnectMaterial.url`), so the
   * row's is never dialled; without one recorded, the target carries a placeholder that cannot
   * resolve. Absent: a Boat run with no endpoint recorded yields no target, as before.
   */
  readonly boatEndpointOptional?: boolean;
  /** Control socket path inside a Docker container (docker-exec fallback). */
  readonly socketPath?: string;
  /**
   * Client mTLS material for `wss://` endpoints (Kubernetes). Without it a Kubernetes instance
   * yields no target — the consumer is not configured to authenticate to the daemon.
   */
  readonly websocketTls?: SealantWebSocketClientTls;
  /**
   * Bearer token for `wss://` endpoints fronted by a trusted intermediary (the Cloudflare bridge
   * Worker, the in-VM agent of a Lambda MicroVM). Without it a cloudflare or microvm instance
   * yields no target.
   */
  readonly controlBearerToken?: string;
  /**
   * Per-connection proxy material for Lambda MicroVM instances: given the instance's
   * `resourceId` (the MicroVM id), returns the `prepare` hook that mints the VM's endpoint token
   * for one upgrade (`@sealant/workspaces` `MicrovmEndpointTokens.connectMaterial`). Without it
   * a microvm instance yields no target — the endpoint refuses connections with no token.
   */
  readonly microvmConnectMaterial?: (
    microvmId: string,
  ) => Effect.Effect<WebSocketConnectMaterial, ConnectMaterialError>;
  /**
   * Opens a scoped control `Duplex` over `NodeWssClient` for a workspace running on a paired
   * personal compute node (`paired-node`, ADR 0030). Without it a paired-node instance yields no
   * target.
   */
  readonly pairedNodeControl?: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly resourceId: string;
    readonly runId: string;
  }) => Effect.Effect<Duplex, ConnectMaterialError, Scope.Scope>;
  /**
   * Authoritative persisted workspace owner resolver (e.g. Postgres `workspace_attempts`), used
   * by worker drains, stops, and recovery sweeps whose `workspace_runtime_instances` rows carry no
   * `ownerUserId` column. Fails closed if absent and `instance.ownerUserId` is unset.
   */
  readonly pairedNodeResolveOwner?: PairedNodeOwnerResolver;
}

const UNIX_ENDPOINT_PREFIX = "unix://";
const WSS_ENDPOINT_PREFIX = "wss://";

/**
 * Derives the docker-exec target for a container id. Pure. `containerId` is the `resourceId` returned
 * by `DockerRuntimeAdapter.launch` (the `docker run -d` container id). `socketPath` defaults to the
 * entrypoint's control socket and can be overridden for non-default boots.
 */
export const sealantTargetForDockerContainer = (
  containerId: string,
  socketPath: string = DEFAULT_CONTROL_SOCKET_PATH,
): SealantTarget => ({
  kind: "docker-exec",
  containerId,
  socketPath,
});

/**
 * The URL of a Boat target whose row records none (`boatEndpointOptional`): never dialled, since
 * the connect material names the real one for every connection, and unresolvable if it ever were.
 */
const BOAT_UNRECORDED_ENDPOINT = "wss://boat-control.invalid/";

/**
 * Derives a target from a persisted runtime instance. Pure.
 *
 *  - Docker: prefers the persisted `unix://` host socket, falls back to docker-exec on the
 *    container `resourceId`.
 *  - Kubernetes (`k8s` / `k3s`): the persisted `wss://` endpoint, reachable only with client TLS
 *    material in `options.websocketTls`.
 *
 * Returns `undefined` when the instance cannot be addressed with what the caller has. The second
 * parameter accepts the legacy bare `socketPath` string for source compatibility.
 */
export const sealantTargetForRuntimeInstance = (
  instance: RuntimeInstanceTargetSource,
  options: string | SealantTargetDerivationOptions = {},
): SealantTarget | undefined => {
  const resolved: SealantTargetDerivationOptions =
    typeof options === "string" ? { socketPath: options } : options;
  const socketPath = resolved.socketPath ?? DEFAULT_CONTROL_SOCKET_PATH;
  const endpoint = instance.endpoint?.trim();

  switch (instance.adapter) {
    case "boat": {
      const recorded = endpoint !== undefined && endpoint.length > 0;
      if (
        (recorded
          ? !endpoint.startsWith(WSS_ENDPOINT_PREFIX)
          : resolved.boatEndpointOptional !== true) ||
        instance.runId === undefined ||
        !instance.resourceId ||
        resolved.boatConnectMaterial === undefined
      )
        return undefined;
      const connect = resolved.boatConnectMaterial;
      const runId = instance.runId;
      const sandboxId = instance.resourceId;
      return {
        kind: "websocket",
        url: recorded ? endpoint : BOAT_UNRECORDED_ENDPOINT,
        prepare: connect(runId, sandboxId),
      };
    }
    case "docker": {
      if (endpoint?.startsWith(UNIX_ENDPOINT_PREFIX)) {
        const endpointSocketPath = endpoint.slice(UNIX_ENDPOINT_PREFIX.length);
        if (endpointSocketPath.length > 0) {
          return { kind: "unix-socket", socketPath: endpointSocketPath };
        }
      }
      if (instance.resourceId === null || instance.resourceId.length === 0) {
        return undefined;
      }
      return sealantTargetForDockerContainer(instance.resourceId, socketPath);
    }
    // A host VM's daemon is reached through its runner's `control.sock` on this host, bridged to
    // the guest's vsock port 1024: only the persisted `unix://` endpoint addresses it (there is no
    // `docker exec` into a VM).
    case "host-vm": {
      const endpointSocketPath = endpoint?.startsWith(UNIX_ENDPOINT_PREFIX)
        ? endpoint.slice(UNIX_ENDPOINT_PREFIX.length)
        : "";
      return endpointSocketPath.length === 0
        ? undefined
        : { kind: "unix-socket", socketPath: endpointSocketPath };
    }
    case "k8s":
    case "k3s": {
      if (
        endpoint === undefined ||
        !endpoint.startsWith(WSS_ENDPOINT_PREFIX) ||
        resolved.websocketTls === undefined
      ) {
        return undefined;
      }
      return { kind: "websocket", url: endpoint, tls: resolved.websocketTls };
    }
    // Cloudflare instances are reached through the bridge Worker's control endpoint; the
    // bearer token authenticates this process to the bridge, which terminates auth before
    // proxying the byte stream to sealantd inside the sandbox.
    case "cloudflare": {
      if (
        endpoint === undefined ||
        !endpoint.startsWith(WSS_ENDPOINT_PREFIX) ||
        resolved.controlBearerToken === undefined
      ) {
        return undefined;
      }
      return {
        kind: "websocket",
        url: endpoint,
        auth: { bearerToken: resolved.controlBearerToken },
      };
    }
    // MicroVM instances are reached through the VM's inbound endpoint: the bearer token
    // authenticates this process to the in-VM agent (which relays to the daemon's control
    // socket), and every upgrade also carries a freshly minted endpoint token for the AWS proxy.
    case "microvm": {
      if (
        endpoint === undefined ||
        !endpoint.startsWith(WSS_ENDPOINT_PREFIX) ||
        resolved.controlBearerToken === undefined ||
        resolved.microvmConnectMaterial === undefined ||
        instance.resourceId === null ||
        instance.resourceId.length === 0
      ) {
        return undefined;
      }
      return {
        kind: "websocket",
        url: endpoint,
        auth: { bearerToken: resolved.controlBearerToken },
        prepare: resolved.microvmConnectMaterial(instance.resourceId),
      };
    }
    case "paired-node": {
      const explicitOwner = instance.ownerUserId?.trim();
      const hasExplicitOwner = explicitOwner !== undefined && explicitOwner.length > 0;
      const resolveOwner = resolved.pairedNodeResolveOwner;
      if (
        resolved.pairedNodeControl === undefined ||
        instance.runId === undefined ||
        (!hasExplicitOwner && resolveOwner === undefined)
      ) {
        return undefined;
      }
      const parsed =
        (endpoint !== undefined ? parsePairedNodeEndpoint(endpoint) : undefined) ??
        (instance.resourceId !== null ? parsePairedNodeResourceId(instance.resourceId) : undefined);
      if (parsed === undefined) {
        return undefined;
      }
      const openControl = resolved.pairedNodeControl;
      const runId = instance.runId;
      const fullResourceId = instance.resourceId ?? undefined;
      return {
        kind: "duplex",
        identity: formatPairedNodeEndpoint(parsed.nodeId, parsed.localResourceId),
        open: Effect.gen(function* () {
          const ownerUserId = hasExplicitOwner
            ? explicitOwner
            : yield* resolveOwner!({
                runId,
                ...(fullResourceId === undefined ? {} : { resourceId: fullResourceId }),
              });
          if (ownerUserId === undefined || ownerUserId.trim().length === 0) {
            return yield* new ConnectMaterialError({
              message: `Paired node control target for run '${runId}' has no authoritative workspace ownerUserId.`,
            });
          }
          return yield* openControl({
            nodeId: parsed.nodeId,
            ownerUserId,
            resourceId: parsed.localResourceId,
            runId,
          });
        }),
      };
    }
    case null:
      return undefined;
  }
};

/** Human-readable reason a runtime instance yields no target; for error messages, never thrown. */
export const describeUnaddressableRuntimeInstance = (
  instance: RuntimeInstanceTargetSource,
  options: SealantTargetDerivationOptions = {},
): string => {
  if (instance.adapter === null) {
    return "the runtime instance has no adapter recorded";
  }
  if (instance.adapter === "docker") {
    return "the docker instance has neither a unix:// endpoint nor a container id";
  }
  if (instance.adapter === "host-vm") {
    return "the host-vm instance has no unix:// endpoint recorded";
  }
  if (instance.adapter === "boat")
    return options.boatConnectMaterial === undefined
      ? "the Boat instance needs Boat control access (SEALANT_CREDENTIALS_KEY) which is not configured"
      : "the Boat instance has no wss:// endpoint or Boat VM id recorded";
  if (instance.adapter === "cloudflare") {
    return options.controlBearerToken === undefined
      ? "the cloudflare instance needs a control bearer token (SEALANT_CONTROL_BEARER_TOKEN) which is not configured"
      : "the cloudflare instance has no wss:// endpoint recorded";
  }
  if (instance.adapter === "microvm") {
    if (options.controlBearerToken === undefined) {
      return "the microvm instance needs a control bearer token (SEALANT_CONTROL_BEARER_TOKEN) which is not configured";
    }
    if (options.microvmConnectMaterial === undefined) {
      return "the microvm instance needs endpoint token minting (SEALANT_MICROVM_REGION and AWS credentials) which is not configured";
    }
    return instance.resourceId === null || instance.resourceId.length === 0
      ? "the microvm instance has no MicroVM id recorded"
      : "the microvm instance has no wss:// endpoint recorded";
  }
  if (instance.adapter === "paired-node") {
    if (options.pairedNodeControl === undefined) {
      return "the paired-node instance needs a live NodeWssClient control channel which is not configured";
    }
    if (
      (instance.ownerUserId === undefined ||
        instance.ownerUserId === null ||
        instance.ownerUserId.trim().length === 0) &&
      options.pairedNodeResolveOwner === undefined
    ) {
      return "the paired-node instance has no owner user id to authorize the node connection";
    }
    return "the paired-node instance has no node:// endpoint or paired resource id recorded";
  }
  if (options.websocketTls === undefined) {
    return `the ${instance.adapter} instance needs client TLS material (SEALANT_CONTROL_CLIENT_CERT_PATH / _KEY_PATH / SEALANT_CONTROL_CA_PATH) which is not configured`;
  }
  return `the ${instance.adapter} instance has no wss:// endpoint recorded`;
};

/** A finished one-shot exec: the decoded STDOUT and the process exit code. */
export interface ExecInWorkspaceResult {
  readonly stdout: string;
  readonly exitCode: number;
}

/** Command to run in the workspace (a constrained subset of `SealantExecOptions`). */
export interface ExecInWorkspaceCommand {
  readonly executable: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  /**
   * The run this command is part of. The daemon stamps it on the process's events, so another
   * run's recorder, which sees every event on its own connection, leaves them out, and the
   * full-stream ingester files them under this run rather than its own.
   */
  readonly executionId?: string;
  /**
   * How long the whole command may take, connecting and reading its output included, before it is
   * given up and the daemon ends the process. Default {@link EXEC_IN_WORKSPACE_TIMEOUT_MS}.
   */
  readonly timeoutMillis?: number;
}

/**
 * The default bound on {@link execInWorkspace}: a daemon or process that stops answering never
 * holds the worker's fiber for longer than this.
 */
export const EXEC_IN_WORKSPACE_TIMEOUT_MS = 5 * 60_000;

/** A command run in a workspace did not finish within its bound; the daemon was told to end it. */
export class ExecInWorkspaceTimeout extends Schema.TaggedError<ExecInWorkspaceTimeout>()(
  "ExecInWorkspaceTimeout",
  { executable: Schema.String, timeoutMillis: Schema.Number },
) {}

/**
 * The realistic worker-facing API: run one command in a workspace and collect its result.
 *
 * Owns the connection lifecycle (`Effect.scoped` → `SealantRuntime.connect` → exec → drain), so the
 * docker-exec transport child and SDK client are released when the returned Effect completes. STDOUT
 * `ioChunk` bytes are accumulated across the telemetry `Stream` and decoded once `processExited`
 * arrives; the exit code comes from that terminal event. Events are filtered to this exec's
 * `processId` so a shared event stream can't cross-contaminate.
 *
 * Bounded by `command.timeoutMillis` (default {@link EXEC_IN_WORKSPACE_TIMEOUT_MS}): past it the
 * connection is released and the call fails with {@link ExecInWorkspaceTimeout}, and the daemon,
 * told the same bound, ends the process.
 *
 * STDOUT here is the daemon's recorded output, which masks token-shaped text and may drop chunks
 * under pressure: right for showing or checking a command's result, wrong for reading back a file
 * that must be byte-exact. Read those with {@link readWorkspaceFileUnredacted}.
 *
 * Requires `SealantRuntime` in context (e.g. `SealantRuntimeLayer.layer`). All failures
 * land on the typed error channel.
 */
export const execInWorkspace = (
  target: SealantTarget,
  command: ExecInWorkspaceCommand,
): Effect.Effect<ExecInWorkspaceResult, SealantError | ExecInWorkspaceTimeout, SealantRuntime> => {
  const timeoutMillis = command.timeoutMillis ?? EXEC_IN_WORKSPACE_TIMEOUT_MS;
  return Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* SealantRuntime;
      const session = yield* runtime.connect(target);

      const accepted = yield* session.exec({
        executable: command.executable,
        ...(command.args === undefined ? {} : { args: command.args }),
        ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
        ...(command.executionId === undefined ? {} : { executionId: command.executionId }),
        stdin: false,
        timeoutMillis,
      });

      // Drain telemetry to the terminal `processExited` (inclusive: `takeUntil` keeps the matching
      // event), filtered to this exec so a shared stream can't cross-contaminate. Collect rather than
      // fold-in-place so the accumulation stays referentially transparent.
      const events = yield* session.events.pipe(
        Stream.filter(
          (event: EventEnvelope) =>
            event.processId === undefined || event.processId === accepted.processId,
        ),
        Stream.takeUntil((event: EventEnvelope) => event.payload.case === "processExited"),
        Stream.runCollect,
      );

      const stdoutChunks: Buffer[] = [];
      let exitCode: number | undefined;
      for (const event of events) {
        const payload = event.payload;
        if (
          payload.case === "ioChunk" &&
          payload.value.stream === StreamKind.STDOUT &&
          payload.value.content !== undefined
        ) {
          stdoutChunks.push(Buffer.from(payload.value.content));
        } else if (payload.case === "processExited") {
          exitCode = payload.value.exitCode;
        }
      }

      return {
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        // `processExited` is the only path out of `takeUntil`; the fallback only guards a stream that
        // ended early (e.g. daemon close), which surfaces as a non-zero sentinel rather than a throw.
        exitCode: exitCode ?? -1,
      };
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMillis),
      orElse: () =>
        Effect.fail(
          new ExecInWorkspaceTimeout({
            executable: command.executable,
            timeoutMillis,
          }),
        ),
    }),
  );
};

/** The default bound on {@link readWorkspaceFileUnredacted}. */
export const READ_WORKSPACE_FILE_TIMEOUT_MS = 30_000;
/** The largest file {@link readWorkspaceFileUnredacted} reads: a login file is a few KiB. */
export const READ_WORKSPACE_FILE_MAX_BYTES = 1024 * 1024;

/** A workspace file could not be read whole (missing, unreadable, too large, cut short). */
export class WorkspaceFileReadError extends Schema.TaggedError<WorkspaceFileReadError>()(
  "WorkspaceFileReadError",
  { path: Schema.String, reason: Schema.String },
) {}

/**
 * INTERNAL. Reads one file of a workspace exactly as it is on disk, for a caller that stores it
 * back (credential sync-back): over the daemon's exec-attach channel, which carries the process's
 * bytes as written, never redacted and never dropped. The recorded output {@link execInWorkspace}
 * reads masks token-shaped text, so a login read that way would be stored back as
 * `***REDACTED***`.
 *
 * The contents come back `Redacted`, so a log or an error that picks them up prints nothing. Never
 * log the unwrapped value. `path` is expanded by the workspace's shell (`$HOME` is the daemon
 * user's); it must be a constant, never input. Fails with {@link WorkspaceFileReadError} unless the
 * whole file arrived and `cat` exited 0, and with {@link ExecInWorkspaceTimeout} past
 * `timeoutMillis` (default {@link READ_WORKSPACE_FILE_TIMEOUT_MS}).
 */
export const readWorkspaceFileUnredacted = (
  target: SealantTarget,
  path: string,
  options: { readonly timeoutMillis?: number; readonly maxBytes?: number } = {},
): Effect.Effect<
  Redacted.Redacted,
  SealantError | ExecInWorkspaceTimeout | WorkspaceFileReadError,
  SealantRuntime
> => {
  const timeoutMillis = options.timeoutMillis ?? READ_WORKSPACE_FILE_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? READ_WORKSPACE_FILE_MAX_BYTES;
  const refused = (reason: string) => new WorkspaceFileReadError({ path, reason });
  return Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* SealantRuntime;
      const session = yield* runtime.connect(target);
      // stderr is discarded so the channel, which carries both, holds the file's bytes alone.
      const process = yield* session.execAttached({
        executable: "sh",
        args: ["-c", `exec cat -- "${path}" 2>/dev/null`],
        timeoutMillis,
      });
      const chunks: Uint8Array[] = [];
      let size = 0;
      yield* process.output.pipe(
        Stream.runForEach((chunk) => {
          size += chunk.byteLength;
          if (size > maxBytes) return Effect.fail(refused(`it is larger than ${maxBytes} bytes`));
          chunks.push(chunk);
          return Effect.void;
        }),
      );
      const exit = yield* process.exit;
      if (exit.error !== undefined) return yield* refused("the daemon ended its read");
      if (exit.exitCode !== 0)
        return yield* refused(
          exit.exitCode === undefined
            ? `the read ended by signal ${String(exit.signal ?? "unknown")}`
            : `the read exited with code ${exit.exitCode}`,
        );
      return Redacted.make(Buffer.concat(chunks).toString("utf8"));
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMillis),
      orElse: () => Effect.fail(new ExecInWorkspaceTimeout({ executable: "cat", timeoutMillis })),
    }),
  );
};
