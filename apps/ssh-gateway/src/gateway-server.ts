import { createServer as createNetServer, type Socket } from "node:net";

import type { AuthContext, Connection, PseudoTtyInfo } from "ssh2";
import ssh2 from "ssh2";
const { Server, utils } = ssh2;

import type { CaptureContext } from "@sealant/observability";
import {
  type Channel,
  ConnectionLostError,
  EXEC_ATTACH_STDERR_CAPABILITY,
  EXEC_ATTACH_STDIN_CAPABILITY,
  SESSION_PACE_OUTPUT_CAPABILITY,
} from "@sealant/runtime-client";
import { computeSshPublicKeyFingerprint } from "@sealant/validators/ssh-public-key";
import type { PrepareRunner } from "@sealant/workspaces";

import {
  createAdmission,
  DEFAULT_ADMISSION_LIMITS,
  type AdmissionLimits,
  type AdmissionTicket,
} from "./admission.js";
import {
  findAuthorizedKey,
  type AuthorizedKeyEntry,
  type VerifyFunction,
} from "./authorized-keys.js";
import {
  bridgeChannel,
  bridgeForward,
  closeQuietly,
  tellClient,
  type ClientDataSink,
  type SshChannelSide,
} from "./bridge-channel.js";
import {
  ControlClient,
  EXEC_USER_CAPABILITY,
  SFTP_USER_CAPABILITY,
  type ShellSession,
  type ExecSession,
} from "./control-client.js";
import type { PrincipalLookup } from "./principal-resolver.js";
import { finalizeInteractiveRun, startInteractiveRun } from "./run-recorder.js";
import { forwardSshSignal } from "./signals.js";
import {
  parseWorkspaceIdFromUsername,
  resolveWorkspaceControlTarget,
  toControlTarget,
  SshKeyNoLongerRegisteredError,
  type ControlTargetOptions,
  type WorkspaceSshTarget,
} from "./workspace-target.js";

/*
Gateway architecture in one sentence (gateway-spec §3):
client SSH session <-> this process <-> sealantd *control connection* to the workspace's control.sock.

The gateway is still an `ssh2.Server` toward the client (its own host key is the single known_hosts
the user sees, pubkey auth identifies a principal). But instead of dialing an inner sshd, it opens one
sealantd control connection per client connection (§2 transport) and maps each SSH channel to a
control command + a daemon byte channel (§3.3). When the client disconnects, closing the control
connection tears down every daemon channel it owned (§0.3).
*/

export interface SshGatewayServerConfig {
  readonly host: string;
  readonly port: number;
  readonly hostKey: string;
  readonly banner?: string;
  readonly allowedClientKeys: ReadonlyArray<AuthorizedKeyEntry>;
  readonly workspaceUsernamePrefix: string;
  readonly coreApiBaseUrl: string;
  readonly gatewayToken: string;
  /** Resolves an offered key to its owning principal via the API (DB-registered keys). */
  readonly lookupPrincipal: PrincipalLookup;
  /** How this gateway reaches each runtime family (client TLS for Kubernetes `wss://`). */
  readonly controlTargetOptions?: ControlTargetOptions;
  /**
   * Runs a control target's `prepare` (a MicroVM's endpoint token) on the services the gateway's
   * layer captured, so its logs and spans stay the gateway's and a closed connection interrupts it.
   */
  readonly runPrepare: PrepareRunner;
  /** What a connection is held to before it logs in (`admission.ts`); sshd-like defaults. */
  readonly limits?: AdmissionLimits;
  /**
   * How often a logged-in connection asks again whether it is still authorized (its key still
   * registered, the workspace still its principal's), ending it when not. This is what ends a
   * connection that opens nothing new after its key is removed. 0 turns it off.
   */
  readonly keyRecheckIntervalMs?: number;
  /**
   * How long `stop()` lets open connections finish before it closes them: a deploy then waits at
   * most this long, instead of until every interactive session ends.
   */
  readonly shutdownGraceMs?: number;
  /**
   * How long `stop()` then waits for the closed connections' runs to be captured and marked
   * completed. A process that exits first leaves them "running" until their workspaces stop.
   */
  readonly finishRunsGraceMs?: number;
  /**
   * How often the gateway asks a quiet client whether it is still there. A client that misses
   * {@link KEEPALIVE_COUNT_MAX} answers in a row has gone (a laptop asleep, a dropped network), and
   * its connection is ended, with the shells and commands it ran.
   */
  readonly keepaliveIntervalMs?: number;
  /**
   * Where a failure a boundary caught is reported (the process's Sentry capture, redacted). Absent:
   * nowhere beyond the log line each boundary writes.
   */
  readonly captureError?: (error: unknown, context?: CaptureContext) => void;
}

/** Default for `keepaliveIntervalMs`: a vanished client is let go after about 90 s. */
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 30_000;

/** Keepalives a client may leave unanswered before its connection ends. */
const KEEPALIVE_COUNT_MAX = 3;

/**
 * How long an accepted socket stays quiet before the kernel probes it: it closes one whose peer
 * vanished even when SSH is not speaking on it yet.
 */
const TCP_KEEPALIVE_DELAY_MS = 30_000;

/** Default for `keyRecheckIntervalMs`. */
export const DEFAULT_KEY_RECHECK_INTERVAL_MS = 60_000;

/** Default for `shutdownGraceMs`: well inside Kubernetes' default 30 s termination grace. */
export const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;

/**
 * Default for `finishRunsGraceMs`: with `shutdownGraceMs`, still inside Kubernetes' default 30 s.
 * Room for a run's capture (10 s at most) or for its completion and the retries of it.
 */
export const DEFAULT_FINISH_RUNS_GRACE_MS = 10_000;

/** A key accepted for auth: who it belongs to + how to verify a signature made with it. */
interface ResolvedClientKey {
  readonly principalId: string;
  readonly verify: VerifyFunction;
  /** The registered key's fingerprint; undefined for a key from the allowlist file. */
  readonly keyFingerprint: string | undefined;
}

/** Build a signature verifier for a DB-resolved key from the raw blob the client offered. */
const toOfferedKeyVerifier = (keyData: Buffer): VerifyFunction | undefined => {
  const parsed = utils.parseKey(keyData);

  if (parsed instanceof Error) {
    return undefined;
  }

  return parsed.verify.bind(parsed);
};

/** What an SSH session channel runs in the workspace: the daemon channels carrying its output. */
interface RunningOnChannel {
  readonly channel: Channel;
  readonly stderrChannel?: Channel | undefined;
}

/**
 * Stops what an SSH session channel ran once its client closes the channel, unless it already
 * ended in the workspace (the workspace's `End` closed its daemon channel). Closing a terminal, or
 * one channel of a shared connection (an OpenSSH ControlMaster, VS Code's), would otherwise leave
 * its shell or command running until the whole connection closes: still counted against the
 * workspace's sessions, and keeping it from going idle. Called as the channel is accepted, so a
 * close that lands while the channel is still being set up is caught too.
 */
const stopOnClientClose = (sshChannel: {
  once(event: "close", listener: () => void): unknown;
}): {
  /**
   * Name what the channel now runs and how to stop it. Answers false, having stopped it, when the
   * client already closed the channel: there is nothing left to bridge it to.
   */
  readonly running: (running: RunningOnChannel, stop: () => Promise<void>) => boolean;
} => {
  let closed = false;
  let stopRunning: (() => void) | undefined;
  sshChannel.once("close", () => {
    closed = true;
    stopRunning?.();
  });
  return {
    running: (running, stop) => {
      stopRunning = () => {
        // Ended cleanly in the workspace: nothing is left to stop. A stream sealantd ended with an
        // error (an attachment that fell behind) may have left the session or process running.
        const cause = running.channel.closeCause;
        if (cause?.kind === "remote" && (cause.end.error === undefined || cause.end.error === "")) {
          return;
        }
        closeQuietly(() => running.channel.destroy());
        if (running.stderrChannel !== undefined) {
          const stderrChannel = running.stderrChannel;
          closeQuietly(() => stderrChannel.destroy());
        }
        // Best effort: it may have ended meanwhile, and the connection closing stops it anyway.
        void stop().catch(() => undefined);
      };
      if (closed) stopRunning();
      return !closed;
    },
  };
};

/** Whether `target` names another executor than the one the connection first reached. */
const startedAnotherExecutor = (target: WorkspaceSshTarget, first: WorkspaceSshTarget): boolean =>
  target.attemptId !== first.attemptId || target.runtime.resourceId !== first.runtime.resourceId;

/**
 * Why a channel could not start, in one line for the person. The runtime client names a control
 * connection that closed (or never opened) as "client is closed", which says nothing to them.
 */
const setupFailureReason = (error: unknown): string => {
  if (
    error instanceof ConnectionLostError ||
    (error instanceof Error && error.message === "client is closed")
  ) {
    return "the workspace did not answer; it may be stopping or restarting. Try again in a moment.";
  }
  return (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
};

/**
 * The environment a terminal session starts with: the client's `env` requests, and `TERM` from its
 * `pty-req` when no `env` request named one, as sshd sets it. Without it a client that sends no
 * `SendEnv TERM` (OpenSSH's default) gets the daemon's default terminal, not the one it emulates.
 */
const terminalEnv = (
  env: Readonly<Record<string, string>>,
  ptyTerm: string | undefined,
): Record<string, string> =>
  env.TERM === undefined && ptyTerm !== undefined && ptyTerm !== ""
    ? { ...env, TERM: ptyTerm }
    : { ...env };

/** The terminal a `pty-req` names: ssh2 passes it as `term`, which its type definitions omit. */
const ptyTermOf = (info: PseudoTtyInfo): string | undefined =>
  "term" in info && typeof info.term === "string" ? info.term : undefined;

/** Ends a session channel whose setup failed, telling the person why on its stderr. */
const refuseSetup = (sshChannel: SshChannelSide, what: string, error: unknown): void => {
  tellClient(sshChannel, `sealant: could not start ${what}: ${setupFailureReason(error)}\n`);
  sshChannel.exit(1);
  sshChannel.end();
};

// One incoming client connection maps to exactly one workspace and one lazily-opened control
// connection. SSH channels are then mapped onto control commands across that connection.
/** How long an ended connection's client has to close before its socket is destroyed. */
const END_TO_DESTROY_MS = 2_000;

const bindClientConnection = (
  incomingConnection: Connection,
  config: SshGatewayServerConfig,
  ticket: AdmissionTicket,
  socket: Socket,
  /** Called once the connection has closed and its run is finished (or it had none). */
  finished: () => void,
) => {
  // The workspace routing decision comes from the SSH username (ws-<id>); the real per-workspace gate is
  // the API, keyed by the authenticated principal. Both are set once auth passes.
  let workspaceId: string | undefined;
  let principalId: string | undefined;
  // The registered key the connection logged in with; every later target answer checks it is
  // still the principal's. Undefined for a key from the allowlist file, which nothing removes.
  let keyFingerprint: string | undefined;
  let ended = false;
  let recheckTimer: ReturnType<typeof setInterval> | undefined;

  const endConnection = (reason: string) => {
    if (ended) return;
    ended = true;
    // Only a logged-in connection's end is worth a line: before login, anyone can cause one.
    if (principalId !== undefined) {
      console.warn("[ssh-gateway] ending a connection", {
        workspaceId,
        principalId,
        reason,
      });
    }
    incomingConnection.end();
    // `end()` sends DISCONNECT and half-closes, and ssh2 goes on reading: a client that ignores the
    // DISCONNECT could keep writing into channels it already had open. The socket goes after a
    // moment either way.
    setTimeout(() => {
      socket.destroy();
    }, END_TO_DESTROY_MS).unref();
  };
  // A single client connection gets a single control connection at a time; channels multiplex
  // over it. One that failed to open, or has closed since, is forgotten, so the next channel opens
  // a new one: an OpenSSH ControlMaster or VS Code connection outlives a dropped control
  // connection instead of refusing every channel until it reconnects.
  let controlPromise: Promise<ControlClient> | undefined;
  let controlClient: ControlClient | undefined;
  // The target the connection's first control connection was opened for: a later answer naming
  // another executor means the workspace restarted under this connection, and its channels are
  // refused. A control connection opened again goes to the same executor or not at all.
  let controlTarget: WorkspaceSshTarget | undefined;
  // What the daemon names beyond the schema (running processes as a user, an exec's stdin on its
  // channel, ...), read once per control connection when first needed.
  let daemonSupports: Promise<ReadonlySet<string>> | undefined;
  // The interactive run recording this connection (one SSH connection = one run), registered once
  // with its first control connection. Undefined until then, and stays undefined when recording is
  // unavailable (best-effort).
  let runRegistered: Promise<void> | undefined;
  let recordedRunId: string | undefined;
  let recordedRunOwner: string | undefined;

  /**
   * The workspace's target as the API answers it now. Unless `checkKey` is false (the gateway's own
   * capture as the connection closes), the answer comes only while the connection's key is still
   * registered; an outright refusal ends the connection, so nothing more opens on it.
   */
  const executorChangedMessage = () =>
    `Workspace ${String(workspaceId)} started another executor since this connection opened: reconnect.`;

  const resolveTarget = async (
    options: { readonly checkKey: boolean } = { checkKey: true },
  ): Promise<WorkspaceSshTarget> => {
    if (workspaceId === undefined || principalId === undefined) {
      throw new Error("Incoming SSH connection is not mapped to an authorized workspace.");
    }
    try {
      return await resolveWorkspaceControlTarget({
        apiBaseUrl: config.coreApiBaseUrl,
        gatewayToken: config.gatewayToken,
        principalId,
        workspaceId,
        ...(options.checkKey && keyFingerprint !== undefined ? { keyFingerprint } : {}),
      });
    } catch (error) {
      if (options.checkKey && error instanceof SshKeyNoLongerRegisteredError) {
        endConnection(error.message);
      }
      throw error;
    }
  };
  const ensureControl = async (): Promise<ControlClient> => {
    if (workspaceId === undefined || principalId === undefined) {
      throw new Error("Incoming SSH connection is not mapped to an authorized workspace.");
    }

    if (controlPromise === undefined) {
      // Defer the control connection until the first channel request: no work for auth failures, and
      // the API authorizes principal x workspace at resolve time (§3.4).
      const resolvedWorkspaceId = workspaceId;
      const resolvedPrincipalId = principalId;
      const opening: Promise<ControlClient> = (async () => {
        const target = await resolveTarget();
        if (controlTarget === undefined) {
          controlTarget = target;
        } else if (startedAnotherExecutor(target, controlTarget)) {
          throw new Error(executorChangedMessage());
        }
        // Register the session's run BEFORE any daemon channel opens so its id can be threaded as
        // the execution id on every session/exec — that threading is what attributes the session's
        // telemetry to this run. Undefined (recording unavailable) never blocks access.
        runRegistered ??= startInteractiveRun({
          config: {
            apiBaseUrl: config.coreApiBaseUrl,
            gatewayToken: config.gatewayToken,
          },
          workspaceId: resolvedWorkspaceId,
          ownerUserId: resolvedPrincipalId,
        }).then((runId) => {
          recordedRunId = runId;
          recordedRunOwner = resolvedPrincipalId;
          return undefined;
        });
        await runRegistered;
        const client = ControlClient.open(
          toControlTarget(target, config.controlTargetOptions ?? {}),
          { runPrepare: config.runPrepare },
        );
        controlClient = client;
        daemonSupports = undefined;
        void client.closed.then(() => {
          if (controlPromise !== opening) return undefined;
          controlPromise = undefined;
          controlClient = undefined;
          daemonSupports = undefined;
          return undefined;
        });
        return client;
      })();
      controlPromise = opening;
      opening.catch(() => {
        if (controlPromise === opening) controlPromise = undefined;
      });
    }

    return controlPromise;
  };

  /**
   * Who a new session channel (shell, exec, sftp) runs as, asked of the API for every channel, so
   * a change to the workspace's SSH user reaches the next channel of a connection already open (an
   * OpenSSH ControlMaster, VS Code's reused connection), never only the next connection. A user
   * goes only to a daemon that reports `exec.user` (an older one ignores `user` and would run the
   * process as root); sealantd itself refuses root and anyone who is not one of the executor's
   * people. Null: root, as the API stated it.
   */
  /**
   * The control connection, for a channel the API has just authorized: every channel, a port
   * forward's included, asks afresh, so an answer kept from opening the control connection never
   * stands in for a reset, a restart, a removed key or an API refusal.
   */
  const authorizedControl = async (
    options: { readonly checkKey: boolean } = { checkKey: true },
  ): Promise<{
    readonly control: ControlClient;
    readonly target: WorkspaceSshTarget;
  }> => {
    const control = await ensureControl();
    const target = await resolveTarget(options);
    if (controlTarget === undefined || startedAnotherExecutor(target, controlTarget)) {
      throw new Error(executorChangedMessage());
    }
    return { control, target };
  };

  const sessionChannel = async (
    options: { readonly checkKey: boolean } = { checkKey: true },
  ): Promise<{
    readonly control: ControlClient;
    readonly user: string | null;
  }> => {
    const { control, target } = await authorizedControl(options);
    const user = target.sessionUser;
    if (user !== null) {
      daemonSupports ??= control.supports();
      if (!(await daemonSupports).has(EXEC_USER_CAPABILITY)) {
        throw new Error(
          `Workspace ${String(workspaceId)} runs its SSH sessions as a user, and its sealantd does not report ${EXEC_USER_CAPABILITY}.`,
        );
      }
    }
    return { control, user };
  };

  /**
   * Start a login-shell exec and bridge the SSH channel to it. On a sealantd that names
   * `exec.attach-stdin.v1` the client's stdin rides the exec's own channel, with its flow control,
   * and the client's EOF ends the channel, which closes stdin after the last byte. On an older one
   * that channel takes no input, so stdin goes as control requests there. On one that names
   * `exec.attach-stderr.v1` stderr comes on a channel of its own and goes to the client's stderr;
   * an older one mixes it into the output. The capabilities are read once per connection.
   * Undefined when the client closed the channel before the exec started: it is stopped again.
   */
  const bridgeExec = async (
    sshChannel: SshChannelSide,
    control: ControlClient,
    closing: ReturnType<typeof stopOnClientClose>,
    input: Omit<Parameters<ControlClient["execLogin"]>[0], "separateStderr">,
  ): Promise<ExecSession | undefined> => {
    daemonSupports ??= control.supports();
    const supports = await daemonSupports.catch(() => new Set<string>());
    const exec = await control.execLogin({
      ...input,
      separateStderr: supports.has(EXEC_ATTACH_STDERR_CAPABILITY),
    });
    if (!closing.running(exec, () => control.killProcess(exec.processId))) return undefined;
    const stdin: ClientDataSink = supports.has(EXEC_ATTACH_STDIN_CAPABILITY)
      ? { clientData: "channel" }
      : {
          clientData: (data) => control.writeProcessStdin(exec.processId, data),
          onClientEof: () => control.closeProcessStdin(exec.processId),
        };
    bridgeChannel({
      sshChannel,
      channel: exec.channel,
      stderrChannel: exec.stderrChannel,
      relayExit: true,
      ...stdin,
    });
    return exec;
  };

  /**
   * Open a PTY session and bridge the SSH channel to it: a login shell, or with a `command`, that
   * command in the terminal (`ssh -t host cmd`). On a sealantd that names
   * `session.pace-output.v1` the session waits for the client, so a client that reads slowly or
   * pauses still gets every byte; an older one keeps writing, and the terminal is attached without
   * an output window. Undefined when the client closed the channel before the session opened: it
   * is closed again.
   */
  const bridgeTerminal = async (
    sshChannel: SshChannelSide,
    control: ControlClient,
    closing: ReturnType<typeof stopOnClientClose>,
    pty: PseudoTtyInfo,
    input: {
      readonly command?: string;
      readonly env: Record<string, string>;
      readonly user: string | undefined;
    },
  ): Promise<ShellSession | undefined> => {
    // §3.3 shell + §3.5 login semantics: openSession{login} -> attachSession{Interactive}.
    const env = terminalEnv(input.env, ptyTermOf(pty));
    daemonSupports ??= control.supports();
    const supports = await daemonSupports.catch(() => new Set<string>());
    const shell = await control.openShell({
      command: input.command,
      cols: pty.cols,
      rows: pty.rows,
      term: env.TERM,
      env,
      executionId: recordedRunId,
      user: input.user,
      paceOutput: supports.has(SESSION_PACE_OUTPUT_CAPABILITY),
    });
    if (!closing.running(shell, () => control.closeSession(shell.sessionId))) return undefined;
    bridgeChannel({
      sshChannel,
      channel: shell.channel,
      clientData: (data) => control.writeSessionInput(shell.sessionId, data),
      relayExit: true,
    });
    return shell;
  };

  // OpenSSH sends every offered key twice (an unsigned probe, then a signed proof), so the API
  // lookup result is cached per connection to avoid a second round-trip. A key found unknown is
  // remembered too, so offering it again costs nothing. A removed key is caught after login by the
  // target check every channel makes.
  let cachedLookup: { readonly cacheKey: string; readonly principalId: string } | undefined;
  const unknownKeys = new Set<string>();

  // Resolution order: static file allowlist first (local, synchronous, works when the API is
  // down — the operator break-glass path), then the API lookup for DB-registered keys. A key in
  // both resolves to the file's principal; DB revocation cannot override a file entry by design.
  const resolveOfferedKeyPrincipal = async (offered: {
    readonly algo: string;
    readonly data: Buffer;
  }): Promise<ResolvedClientKey | undefined> => {
    const fileEntry = findAuthorizedKey(config.allowedClientKeys, offered);

    if (fileEntry !== undefined) {
      return {
        principalId: fileEntry.principalId,
        verify: fileEntry.verify,
        keyFingerprint: undefined,
      };
    }

    const cacheKey = `${offered.algo}:${offered.data.toString("base64")}`;
    if (unknownKeys.has(cacheKey)) {
      return undefined;
    }
    let resolvedPrincipalId =
      cachedLookup?.cacheKey === cacheKey ? cachedLookup.principalId : undefined;

    if (resolvedPrincipalId === undefined) {
      // Each lookup is spent from the source's budget before the API is asked: one address cannot
      // spend what everyone else's logins need.
      if (!ticket.takeKeyLookup()) {
        endConnection("its source spent its key lookups");
        return undefined;
      }
      const lookup = await config.lookupPrincipal({
        algo: offered.algo,
        data: offered.data,
      });

      if (lookup.kind === "error") {
        // Lookup failure is NOT "unknown key": log loudly (fingerprint only — never key material)
        // and reject this attempt rather than silently degrading auth semantics.
        console.error("[ssh-gateway] principal lookup failed", {
          fingerprint: computeSshPublicKeyFingerprint(offered.data),
          error: lookup.message,
        });
        config.captureError?.(new Error(`principal lookup failed: ${lookup.message}`), {
          tags: { "sealant.boundary": "ssh.principal-lookup" },
        });
        return undefined;
      }

      if (lookup.kind === "not-found") {
        unknownKeys.add(cacheKey);
        return undefined;
      }

      // A registered key costs its source nothing: the budget is for keys nobody holds, so a busy
      // office or CGNAT address that logs in often keeps it (sshd's PerSourcePenalties charges
      // failures alone). Every channel re-checks the key, so the refund admits nothing more.
      ticket.refundKeyLookup();
      resolvedPrincipalId = lookup.principalId;
      cachedLookup = { cacheKey, principalId: resolvedPrincipalId };
    }

    // The API matched this exact blob's fingerprint, so verifying signatures against the offered
    // key is sound: the signature proves possession, the DB proves the blob -> principal binding.
    const verify = toOfferedKeyVerifier(offered.data);

    if (verify === undefined) {
      return undefined;
    }

    return {
      principalId: resolvedPrincipalId,
      verify,
      keyFingerprint: computeSshPublicKeyFingerprint(offered.data),
    };
  };

  /** Refuses one attempt; the connection ends once it has made all it may (sshd MaxAuthTries). */
  const refuse = (ctx: AuthContext, methods?: Array<"publickey">) => {
    if (methods === undefined) {
      ctx.reject();
    } else {
      ctx.reject(methods);
    }
    // OpenSSH opens with method `none` to learn the methods; sshd does not count it either.
    if (ctx.method !== "none" && ticket.refusedAttempt()) {
      endConnection("too many authentication attempts");
    }
  };

  const handleAuthentication = async (ctx: AuthContext): Promise<void> => {
    // An ended connection still reads what the client sent before it learned: none of it is
    // looked up.
    if (ended) {
      return;
    }

    // We only support public-key auth at the gateway boundary.
    if (ctx.method !== "publickey") {
      refuse(ctx, ["publickey"]);
      return;
    }

    const resolvedWorkspaceId = parseWorkspaceIdFromUsername(
      ctx.username,
      config.workspaceUsernamePrefix,
    );

    if (resolvedWorkspaceId === undefined) {
      refuse(ctx);
      return;
    }

    // Runs in the probe phase too: rejecting an unknown key at probe is how clients move on to
    // their next identity instead of burning a signed attempt on a doomed key.
    const key = await resolveOfferedKeyPrincipal({
      algo: ctx.key.algo,
      data: ctx.key.data,
    });

    if (ended) {
      // Its source spent its key lookups: the connection is already gone.
      return;
    }

    if (key === undefined) {
      refuse(ctx);
      return;
    }

    if (ctx.signature === undefined) {
      // OpenSSH may probe a key before sending a signed proof. Accepting here means
      // "this key is recognized", not "auth is complete".
      ctx.accept();
      return;
    }

    if (ctx.blob === undefined) {
      refuse(ctx);
      return;
    }

    const hashAlgo = typeof ctx.hashAlgo === "string" ? ctx.hashAlgo : undefined;
    // Signature verification proves possession of the private key for an allowed pubkey.
    if (!key.verify(ctx.blob, ctx.signature, hashAlgo)) {
      refuse(ctx);
      return;
    }

    // The username is only a routing hint now; the principal (key owner) is the authorization subject.
    workspaceId = resolvedWorkspaceId;
    principalId = key.principalId;
    keyFingerprint = key.keyFingerprint;
    ctx.accept();
  };

  incomingConnection.on("authentication", (ctx: AuthContext) => {
    // The handler awaits the API lookup, so it settles the ctx asynchronously; ssh2 blocks the
    // client on SSH_MSG_USERAUTH_* until then. The catch is the single-settle safety net — if the
    // handler throws after partial progress (or the connection died mid-await), force a reject.
    void handleAuthentication(ctx).catch(() => {
      try {
        ctx.reject();
      } catch {
        // Connection already torn down.
      }
    });
  });

  incomingConnection.on("ready", () => {
    ticket.loggedIn();
    const recheckMs = config.keyRecheckIntervalMs ?? DEFAULT_KEY_RECHECK_INTERVAL_MS;
    if (recheckMs > 0) {
      // A connection that opens nothing new is still asked about: a refusal (a removed key) ends
      // it. Any other failure (the API down, the workspace stopping) is left to what it ends.
      recheckTimer = setInterval(() => {
        void resolveTarget().catch(() => undefined);
      }, recheckMs);
      recheckTimer.unref();
    }

    incomingConnection.on("session", (acceptSession) => {
      const session = acceptSession();
      // Request metadata from the client we must replay onto the control session.
      let sessionPty: PseudoTtyInfo | undefined;
      const sessionEnv: Record<string, string> = {};
      // The active shell session (for resize/signal) once a shell channel is open.
      let activeShell: ShellSession | undefined;
      // The active exec session (for signal) once an exec channel is open.
      let activeExec: ExecSession | undefined;

      /** A resize that came while the terminal was opening reaches it once it is open. */
      const resizeIfChangedSince = (
        shell: ShellSession | undefined,
        control: ControlClient,
        opened: { readonly cols: number; readonly rows: number },
      ) => {
        if (shell === undefined || sessionPty === undefined) return;
        const { cols, rows } = sessionPty;
        if (cols === opened.cols && rows === opened.rows) return;
        void control.resizePty(shell.sessionId, cols, rows).catch(() => {});
      };

      session.on("pty", (acceptPty, _rejectPty, info) => {
        // Client asked for a terminal. Remember dimensions/term for openSession.
        sessionPty = info;
        acceptPty();
      });

      session.on("env", (acceptEnv, _rejectEnv, info) => {
        // Accumulate client-requested env (e.g. TERM) for openSession/exec.
        sessionEnv[info.key] = info.val;
        // OpenSSH sends env requests with want_reply=0 (e.g. `SendEnv LANG`), so ssh2 passes no
        // accept callback. Calling it unconditionally throws and tears down the whole connection.
        acceptEnv?.();
      });

      session.on("window-change", (acceptWindowChange, _rejectWindowChange, info) => {
        // Keep terminal resize events flowing to the daemon PTY (§3.3 window-change -> resizePty).
        // Before the terminal is open, the size is kept for it.
        if (sessionPty !== undefined) {
          sessionPty = { ...sessionPty, cols: info.cols, rows: info.rows };
        }
        if (activeShell !== undefined && controlClient !== undefined) {
          void controlClient.resizePty(activeShell.sessionId, info.cols, info.rows).catch(() => {});
        }
        acceptWindowChange?.();
      });

      session.on("signal", (acceptSignal, _rejectSignal, info) => {
        // Forward signals (e.g. Ctrl-C): a shell's through its session, an exec's through its
        // process, as sealantd's wire values.
        if (controlClient !== undefined) {
          void forwardSshSignal(controlClient, info.name, {
            shell: activeShell,
            exec: activeExec,
          })?.catch(() => {});
        }
        acceptSignal?.();
      });

      session.on("shell", (acceptChannel, rejectChannel) => {
        const sshChannel = acceptChannel();
        if (sshChannel === undefined) {
          rejectChannel();
          return;
        }
        const closing = stopOnClientClose(sshChannel);

        void (async () => {
          try {
            const { control, user } = await sessionChannel();
            const sessionUser = user ?? undefined;
            if (sessionPty === undefined) {
              // No pty-req before the shell request: the client is a PROGRAM driving a shell
              // over stdin — `ssh -T` (VS Code Remote-SSH's server bootstrap), `ssh host <
              // script`. A PTY here echoes the client's own input back and interleaves
              // prompts and instrumentation into the stream, corrupting any protocol run
              // over it (Remote-SSH sees its echoed marker strings as protocol messages).
              // Honor no-pty: a plain stdin-driven login shell over the byte-clean exec
              // path — no echo, no prompts, no terminal.
              activeExec = await bridgeExec(sshChannel, control, closing, {
                command: 'exec "${SHELL:-/bin/sh}"',
                env: sessionEnv,
                executionId: recordedRunId,
                user: sessionUser,
              });
              return;
            }
            const opened = { cols: sessionPty.cols, rows: sessionPty.rows };
            activeShell = await bridgeTerminal(sshChannel, control, closing, sessionPty, {
              env: sessionEnv,
              user: sessionUser,
            });
            resizeIfChangedSince(activeShell, control, opened);
          } catch (error) {
            console.error("[ssh-gateway] shell session setup failed", {
              workspaceId,
              error: error instanceof Error ? error.message : String(error),
            });
            config.captureError?.(error, {
              tags: {
                "sealant.boundary": "ssh.shell",
                "sealant.workspace_id": workspaceId,
              },
            });
            refuseSetup(sshChannel, "a shell in this workspace", error);
          }
        })();
      });

      session.on("exec", (acceptChannel, rejectChannel, info) => {
        const sshChannel = acceptChannel();
        if (sshChannel === undefined) {
          rejectChannel();
          return;
        }
        const closing = stopOnClientClose(sshChannel);

        void (async () => {
          try {
            const { control, user } = await sessionChannel();
            const sessionUser = user ?? undefined;
            if (sessionPty !== undefined) {
              // The client asked for a terminal before the command (`ssh -t host vim`): the
              // command runs in one, as sshd runs it, rather than on pipes it would not expect.
              const opened = { cols: sessionPty.cols, rows: sessionPty.rows };
              activeShell = await bridgeTerminal(sshChannel, control, closing, sessionPty, {
                command: info.command,
                env: sessionEnv,
                user: sessionUser,
              });
              resizeIfChangedSince(activeShell, control, opened);
              return;
            }
            // §3.3 exec + §3.5 login: exec{/bin/bash -lc <cmd>, attach:true}; End.exit_code -> exit.
            activeExec = await bridgeExec(sshChannel, control, closing, {
              command: info.command,
              env: sessionEnv,
              executionId: recordedRunId,
              user: sessionUser,
            });
          } catch (error) {
            console.error("[ssh-gateway] exec session setup failed", {
              workspaceId,
              error: error instanceof Error ? error.message : String(error),
            });
            config.captureError?.(error, {
              tags: {
                "sealant.boundary": "ssh.exec",
                "sealant.workspace_id": workspaceId,
              },
            });
            refuseSetup(sshChannel, "the command in this workspace", error);
          }
        })();
      });

      session.on("subsystem", (acceptChannel, rejectChannel, info) => {
        if (info.name !== "sftp") {
          // Parity with prior behavior: only sftp is bridged; other subsystems are rejected.
          rejectChannel();
          return;
        }

        const sshChannel = acceptChannel();
        if (sshChannel === undefined) {
          rejectChannel();
          return;
        }
        const closing = stopOnClientClose(sshChannel);

        void (async () => {
          try {
            const { control, user } = await sessionChannel();
            if (user !== null) {
              // An older sealantd ignores `user` on `openSftp` and would write as root: SFTP runs
              // as the workspace's user only on one that reports it does, and is refused elsewhere.
              daemonSupports ??= control.supports();
              if (!(await daemonSupports).has(SFTP_USER_CAPABILITY)) {
                tellClient(
                  sshChannel,
                  "SFTP is not available in this workspace: it runs its sessions as your user, and its sealantd runs SFTP only as root. Use ssh to copy files (ssh host 'cat > file' < file).\n",
                );
                sshChannel.exit(1);
                sshChannel.end();
                return;
              }
            }
            // §3.3 subsystem:sftp -> openSftp; bridge the subsystem channel <-> the byte channel.
            const { channel } = await control.openSftp({
              ...(recordedRunId === undefined ? {} : { executionId: recordedRunId }),
              ...(user === null ? {} : { user }),
            });
            // Destroying the channel has the client close it on sealantd, which stops the
            // sftp-server: nothing else needs stopping.
            if (!closing.running({ channel }, () => Promise.resolve())) return;
            bridgeChannel({
              sshChannel,
              channel,
              clientData: "channel",
              relayExit: false,
            });
          } catch (error) {
            console.error("[ssh-gateway] sftp subsystem setup failed", {
              workspaceId,
              error: error instanceof Error ? error.message : String(error),
            });
            config.captureError?.(error, {
              tags: {
                "sealant.boundary": "ssh.sftp",
                "sealant.workspace_id": workspaceId,
              },
            });
            refuseSetup(sshChannel, "SFTP in this workspace", error);
          }
        })();
      });
    });

    incomingConnection.on("tcpip", (acceptChannel, rejectChannel, info) => {
      void (async () => {
        try {
          // A forward is a channel like any other: authorized afresh, never on an earlier answer.
          const { control } = await authorizedControl();
          // §3.3 direct-tcpip -> openForward. This is the VS Code Remote-SSH server path: the editor
          // connects *through* the workspace to host:port (openForward connects from inside the
          // container), not from the gateway host.
          const { channel } = await control.openForward(info.destIP, info.destPort, recordedRunId);
          bridgeForward(acceptChannel, channel);
        } catch {
          // Connect failure (or unauthorized) -> deny this forwarded TCP request.
          rejectChannel();
        }
      })();
    });
  });

  incomingConnection.on("error", (error) => {
    // ssh2 ends a connection whose client stopped answering keepalives, but a peer that vanished
    // never answers the end either: the socket goes after a moment, so its shells end with it.
    if ("level" in error && error.level === "client-timeout") {
      endConnection("the client stopped answering keepalives");
      return;
    }
    console.error("[ssh-gateway] incoming connection error", {
      error: error.message,
      workspaceId,
    });
  });

  incomingConnection.on("close", () => {
    ticket.closed();
    if (recheckTimer !== undefined) {
      clearInterval(recheckTimer);
    }
    if (controlPromise === undefined && runRegistered === undefined) {
      finished();
      return;
    }
    // Finalize the run over the control connection (diff capture is best-effort), THEN close it —
    // closing tears down every daemon channel it owns (§0.3). One that dropped since is opened
    // again for the capture.
    void (async () => {
      await runRegistered;
      if (recordedRunId === undefined || recordedRunOwner === undefined) return;
      // The working-tree capture is a login shell in the person's repository: it runs as the
      // workspace's user now, never root (git's configured helpers and filters run in it). When
      // who that is cannot be read, nothing is captured.
      // The gateway's own capture of what was done, not the client's request: it runs even when
      // the connection ended because its key was removed.
      const capture = await sessionChannel({ checkKey: false }).catch(() => undefined);
      await finalizeInteractiveRun({
        config: {
          apiBaseUrl: config.coreApiBaseUrl,
          gatewayToken: config.gatewayToken,
        },
        runId: recordedRunId,
        ownerUserId: recordedRunOwner,
        captureOutput:
          capture === undefined
            ? undefined
            : async (command: string, cwd: string) => {
                const result = await capture.control.execCapture({
                  command,
                  cwd,
                  ...(capture.user === null ? {} : { user: capture.user }),
                });
                return { output: result.output, exitCode: result.exitCode };
              },
      });
    })()
      .catch(() => undefined)
      .then(async () => {
        const control = await controlPromise?.catch(() => undefined);
        control?.close();
        return undefined;
      })
      .finally(finished);
  });
};

/** Waits for every closed connection to finish its run, for at most `graceMs`. */
const finishWithin = async (finishing: ReadonlySet<Promise<void>>, graceMs: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => resolve("timed-out"), graceMs);
  });
  try {
    const outcome = await Promise.race([Promise.allSettled(finishing), timedOut]);
    if (outcome === "timed-out") {
      console.warn("[ssh-gateway] stopping with connections' runs still finishing", {
        connections: finishing.size,
      });
    }
  } finally {
    clearTimeout(timer);
  }
};

/** One TCP connection, as both the listener and ssh2's connection report name it. */
const socketKey = (address: string | undefined, port: number | undefined) =>
  `${String(address)}|${String(port)}`;

// Start listening for incoming client SSH sessions. The gateway owns the TCP listener and hands
// ssh2 only the connections it admits (`admission.ts`): a connection over a limit is dropped as it
// arrives, before any SSH is spoken, and one that has not logged in by its grace time is dropped.
export const startSshGatewayServer = (config: SshGatewayServerConfig) => {
  const admission = createAdmission(config.limits ?? DEFAULT_ADMISSION_LIMITS);
  // Accepted sockets by remote address and port, until ssh2 reports the connection they carry.
  const pending = new Map<string, { readonly socket: Socket; readonly ticket: AdmissionTicket }>();
  // Each connection ssh2 reported, until it has closed and its run is finished.
  const finishing = new Set<Promise<void>>();

  const server = new Server(
    {
      hostKeys: [config.hostKey],
      ...(config.banner === undefined ? {} : { banner: config.banner }),
      keepaliveInterval: config.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
    },
    (incomingConnection, info) => {
      const key = socketKey(info.ip, info.port);
      const admitted = pending.get(key);
      pending.delete(key);
      if (admitted === undefined) {
        // Every socket ssh2 sees came through the listener below; this one did not.
        incomingConnection.end();
        return;
      }
      const finished = Promise.withResolvers<void>();
      finishing.add(finished.promise);
      void finished.promise.then(() => finishing.delete(finished.promise));
      bindClientConnection(
        incomingConnection,
        config,
        admitted.ticket,
        admitted.socket,
        finished.resolve,
      );
    },
  );

  server.on("error", (error: Error) => {
    console.error("[ssh-gateway] server error", {
      error: error.message,
    });
    config.captureError?.(error, { tags: { "sealant.boundary": "ssh.server" } });
  });

  // Every accepted socket until it closes, so `stop()` can close what is still open at its deadline.
  const open = new Set<Socket>();
  const listener = createNetServer((socket) => {
    socket.setKeepAlive(true, TCP_KEEPALIVE_DELAY_MS);
    open.add(socket);
    socket.once("close", () => {
      open.delete(socket);
    });
    const decision = admission.admit(socket.remoteAddress, () => {
      socket.destroy();
    });
    if (decision.kind === "refused") {
      socket.destroy();
      return;
    }
    const key = socketKey(socket.remoteAddress, socket.remotePort);
    pending.set(key, { socket, ticket: decision.ticket });
    socket.once("close", () => {
      pending.delete(key);
      decision.ticket.closed();
    });
    server.injectSocket(socket);
  });
  const sweeper = setInterval(() => {
    admission.sweep();
  }, 60_000);
  sweeper.unref();

  return new Promise<{ stop: () => Promise<void> }>((resolve, reject) => {
    listener.once("error", (error: Error) => {
      clearInterval(sweeper);
      reject(error);
    });
    listener.listen(config.port, config.host, () => {
      listener.on("error", (error: Error) => {
        console.error("[ssh-gateway] listener error", { error: error.message });
      });
      resolve({
        // Stops accepting at once, lets open connections finish for up to `shutdownGraceMs`, then
        // closes the rest: the listener's close waits for every connection it accepted.
        stop: async () => {
          clearInterval(sweeper);
          const closed = new Promise<void>((stopResolve, stopReject) => {
            listener.close((error) => {
              if (error !== undefined) {
                stopReject(error);
                return;
              }

              stopResolve();
            });
          });
          const deadline = setTimeout(() => {
            if (open.size > 0) {
              console.warn("[ssh-gateway] closing connections still open at shutdown", {
                connections: open.size,
              });
            }
            for (const socket of open) socket.destroy();
          }, config.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS);
          try {
            await closed;
          } finally {
            clearTimeout(deadline);
          }
          // Every connection has closed, and each is finishing its run over its control
          // connection: the process exiting now would leave those runs "running".
          await finishWithin(finishing, config.finishRunsGraceMs ?? DEFAULT_FINISH_RUNS_GRACE_MS);
        },
      });
    });
  });
};
