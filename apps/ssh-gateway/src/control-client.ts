import type { Duplex } from "node:stream";

import { callingFiberTraceparent } from "@sealant/observability";
import { SealantClient } from "@sealant/runtime-client";
import type { Channel } from "@sealant/runtime-client";
import {
  AttachMode,
  type CommandResult,
  type StreamAttached,
  type ForwardOpened,
  type SftpOpened,
} from "@sealant/runtime-protocol";
import {
  openControlTransport,
  type ControlTransport,
  type DaemonProcessId,
  type DaemonSessionId,
  type DaemonSignal,
  type SealantTarget,
} from "@sealant/workspaces";

/*
Control client + channel-mux glue (gateway-spec §3.1).

This wraps the `@sealant/runtime-client` SDK (the request/response + channel demux machinery) and the
§2 transport into the single object the gateway drives. Each client SSH connection gets one
`ControlClient`; SSH channels on that connection map to control commands and daemon byte channels
(`Channel`) over the one shared control connection. When the SSH connection closes we `close()` this
client, which drops the control connection and tears down every daemon channel it owned (§0.3).

The SDK exposes typed openers for the channel commands (attachSession / openForward / openSftp /
execAttached), each opening its channel with the connection's output window. The PTY *session*
lifecycle commands (openSession / resizePty / closeSession) have no typed SDK wrapper yet, so we
drive them through the SDK's low-level `request()` with the generated `Command` oneof — still fully
typed against the protobuf surface.
*/

/** Login-shell semantics (gateway-spec §3.5): reproduce the inner sshd's `login -l` / `login -lc`. */
const LOGIN_SHELL = "/bin/bash";

/**
 * How far sealantd may run ahead of the SSH client on an exec's output and stderr, an SFTP channel,
 * a forward, or a terminal opened paced (`channel.output-window.v1`). 2 MiB keeps a 1 Gbit/s link
 * with 15 ms of round trip busy, and at most that much waits in the gateway per channel however
 * slowly the client reads.
 */
export const OUTPUT_WINDOW_BYTES = 2 * 1024 * 1024;

/**
 * The connection carries requests and channels, never events: sealantd stops sending them
 * (`events.mute.v1`), and every channel it opens through the client's openers takes an output
 * window.
 */
const clientOptions = {
  traceContext: callingFiberTraceparent,
  muteEvents: true,
  outputWindowBytes: OUTPUT_WINDOW_BYTES,
} as const;

/** The capability a daemon names when it starts executions and sessions as a user. */
export const EXEC_USER_CAPABILITY = "exec.user";

/** The capability a daemon names when it runs an SFTP bridge as a user (sealantd#155). */
export const SFTP_USER_CAPABILITY = "sftp.user";

/** A PTY interactive session bound to a daemon byte channel, ready to bridge to an SSH shell channel. */
export interface ShellSession {
  /** Daemon session id (for `resizePty` / `closeSession` / input via `writeStdin`). */
  readonly sessionId: string;
  /** Daemon process id of the session leader. */
  readonly processId: string;
  /** The byte channel carrying PTY output inbound and accepting PTY input outbound. */
  readonly channel: Channel;
}

/** A login-shell `exec` bound to a daemon byte channel, ready to bridge to an SSH exec channel. */
export interface ExecSession {
  /** Daemon process id (for `signalProcess`). */
  readonly processId: string;
  /**
   * The byte channel carrying stdout inbound, and stderr too unless `stderrChannel` carries it. On
   * a sealantd that names `exec.attach-stdin.v1` it also takes stdin outbound, and its `end()`
   * closes stdin; on an older one it takes no input and `write` throws.
   */
  readonly channel: Channel;
  /**
   * The process's stderr, when it was asked for apart (`separateStderr`) and sealantd names
   * `exec.attach-stderr.v1`. It ends before `channel`'s `End` brings the exit.
   */
  readonly stderrChannel: Channel | undefined;
}

/** Convert an SSH env record into the daemon's repeated `EnvVar`. */
const toEnvVars = (env: Record<string, string>): Array<{ key: string; value: string }> =>
  Object.entries(env).map(([key, value]) => ({ key, value }));

/** A control command answered with a result other than the one it asked for. */
const unexpectedResult = (expected: string, result: CommandResult["result"]): Error =>
  new Error(`expected result ${expected}, got ${String(result.case)}`);

/**
 * One control connection to a single sealantd instance, driven over the §2 transport. Owns the
 * transport teardown and, via the SDK, every byte channel opened on it.
 */
export class ControlClient {
  readonly #transport: ControlTransport;
  readonly #client: SealantClient;
  /**
   * Resolves once the connection has closed, from either end: the daemon or the network dropped
   * it, the client gave up on a silent one, or `close()` was called. Nothing sent on it is
   * answered after that, and a channel that needs the daemon needs a new connection.
   */
  readonly closed: Promise<void>;

  private constructor(transport: ControlTransport, client: SealantClient) {
    this.#transport = transport;
    this.#client = client;
    const { stream } = transport;
    this.closed = new Promise((resolve) => {
      if (stream.destroyed) {
        resolve();
        return;
      }
      // A `docker exec -i` stdio Duplex may emit "end" without "close", as the client notes.
      stream.once("close", () => resolve());
      stream.once("end", () => resolve());
      stream.once("error", () => resolve());
    });
  }

  /** Open the transport for `target` and build a control client over its framed stream. */
  static open(target: SealantTarget): ControlClient {
    const transport = openControlTransport(target);
    const client = SealantClient.fromStream(transport.stream, clientOptions);
    return new ControlClient(transport, client);
  }

  /**
   * Build a control client over a pre-existing framed Duplex (test seam / future transports). The
   * `close` finalizer just destroys the stream; callers own its lifecycle.
   */
  static fromStream(stream: Duplex): ControlClient {
    const transport: ControlTransport = {
      stream,
      close: () => {
        stream.destroy();
      },
    };
    const client = SealantClient.fromStream(transport.stream, clientOptions);
    return new ControlClient(transport, client);
  }

  /** Probe the control channel (used by tests / readiness checks). */
  async health(): Promise<void> {
    await this.#client.health();
  }

  /** What the daemon names beyond the schema (`exec.user`, ...): read once per connection. */
  async supports(): Promise<ReadonlySet<string>> {
    const capabilities = await this.#client.getCapabilities();
    return new Set(capabilities.supports);
  }

  /**
   * Open a login interactive PTY session and attach to its output as a byte channel (§3.3 shell,
   * §3.5 login semantics). `openSession{shell:/bin/bash, args:["-l"]}` reproduces `login -l`, and
   * with a `command`, `["-lc", command]` runs it in the terminal (`ssh -t host cmd`). The attach
   * replays the session's journal from its start, so what it printed before the attach (a prompt,
   * or all of a quick command's output) reaches the client too.
   *
   * With `paceOutput` (a daemon that names `session.pace-output.v1`) the session waits for its one
   * SSH client, so the attach takes the connection's output window. Without it the session writes
   * its journal however far behind the client is, and a windowed attach would fall off the journal
   * once the client was a few MB behind and lose the rest; the attach then takes no window.
   */
  async openShell(input: {
    /** Run this in the terminal instead of an interactive login shell. */
    readonly command?: string | undefined;
    readonly cols: number;
    readonly rows: number;
    readonly term?: string | undefined;
    readonly env: Record<string, string>;
    readonly cwd?: string | undefined;
    /** Run id threaded as the daemon execution id so this session's events attribute to it. */
    readonly executionId?: string | undefined;
    /** The Linux user the session runs as (a daemon that names `exec.user`); absent: root. */
    readonly user?: string | undefined;
    /**
     * Hold the session's output to the client. Only for a daemon that names
     * `session.pace-output.v1`; an older one ignores it.
     */
    readonly paceOutput?: boolean | undefined;
  }): Promise<ShellSession> {
    const paceOutput = input.paceOutput ?? false;
    const result = await this.#request({
      case: "openSession",
      value: {
        executionId: input.executionId,
        user: input.user,
        shell: LOGIN_SHELL,
        args: input.command === undefined ? ["-l"] : ["-lc", input.command],
        cols: input.cols,
        rows: input.rows,
        term: input.term,
        cwd: input.cwd,
        env: toEnvVars(input.env),
        paceOutput,
      },
    });
    if (result.case !== "sessionOpened") throw unexpectedResult("sessionOpened", result);
    const opened = result.value;

    // The session is open in the workspace: one the gateway cannot attach to would run on, with
    // no SSH channel to stop it, until the whole connection closed.
    const { channel } = await this.#attachSession(opened.sessionId, paceOutput).catch(
      async (error: unknown) => {
        await this.closeSession(opened.sessionId).catch(() => undefined);
        throw error;
      },
    );
    return {
      sessionId: opened.sessionId,
      processId: opened.processId,
      channel,
    };
  }

  /**
   * Run a command as a login shell with its stdio bound to a byte channel (§3.3 exec, §3.5).
   * `exec{/bin/bash, ["-lc", command], attach:true}` reproduces `login -lc "$cmd"`. Its output and
   * stderr channels take the connection's output window, so a client that reads slowly holds the
   * process back instead of overflowing the channel.
   */
  async execLogin(input: {
    readonly command: string;
    readonly env: Record<string, string>;
    readonly cwd?: string;
    /** Run id threaded as the daemon execution id so this exec's events attribute to it. */
    readonly executionId?: string | undefined;
    /** The Linux user the command runs as (a daemon that names `exec.user`); absent: root. */
    readonly user?: string | undefined;
    /**
     * Ask for stderr on a channel of its own. Only for a daemon that names
     * `exec.attach-stderr.v1`; an older one ignores it and mixes stderr into the output.
     */
    readonly separateStderr?: boolean | undefined;
  }): Promise<ExecSession> {
    const { result, channel, stderrChannel } = await this.#client.execAttached({
      ...(input.executionId === undefined ? {} : { executionId: input.executionId }),
      ...(input.user === undefined ? {} : { user: input.user }),
      executable: LOGIN_SHELL,
      args: ["-lc", input.command],
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      env: toEnvVars(input.env),
      stdin: true,
      separateStderr: input.separateStderr ?? false,
    });
    return { processId: result.processId, channel, stderrChannel };
  }

  /**
   * Run a command to completion and collect its combined output (finalize-path helper, e.g. the
   * end-of-session diff capture). Deliberately does NOT thread an execution id: the capture is
   * gateway bookkeeping, not something the user did — it must not appear in the session's record.
   */
  async execCapture(input: {
    readonly command: string;
    readonly cwd?: string;
    readonly timeoutMs?: number;
    /** The workspace's SSH user, whose repository this reads: the capture runs as them. */
    readonly user?: string;
  }): Promise<{
    readonly exitCode: number | undefined;
    readonly output: string;
  }> {
    const exec = await this.execLogin({
      command: input.command,
      env: {},
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.user === undefined ? {} : { user: input.user }),
    });
    const chunks: Buffer[] = [];
    const collect = (async () => {
      try {
        for await (const chunk of exec.channel) {
          chunks.push(Buffer.from(chunk));
        }
      } catch {
        // Iteration ends on close; exit is read from closeCause below.
      }
      const cause = exec.channel.closeCause;
      const exitCode = cause?.kind === "remote" ? (cause.end.exitCode ?? undefined) : undefined;
      return { exitCode, output: Buffer.concat(chunks).toString("utf8") };
    })();

    const timeoutMs = input.timeoutMs ?? 10_000;
    return Promise.race([
      collect,
      new Promise<never>((_, reject) => {
        setTimeout(() => {
          exec.channel.destroy();
          reject(new Error(`execCapture timed out after ${timeoutMs}ms`));
        }, timeoutMs).unref();
      }),
    ]);
  }

  /**
   * Write stdin bytes to a non-PTY attached process as a `writeStdin{processId}` control request,
   * for a sealantd without `exec.attach-stdin.v1`, whose exec channel takes no input.
   * Resolves once sealantd has taken the bytes; rejects when it refuses them, including when the
   * connection already runs as many requests as it takes.
   */
  async writeProcessStdin(processId: string, data: Uint8Array): Promise<void> {
    await this.#client.writeStdin({ processId }, data);
  }

  /** Half-close a non-PTY process's stdin — the client's EOF (`ssh host cmd < file`). */
  async closeProcessStdin(processId: string): Promise<void> {
    try {
      await this.#client.request({ case: "closeStdin", value: { processId } });
    } catch {
      // Best-effort EOF: the process may already have exited.
    }
  }

  /** Write client keystrokes / stdin bytes to a session's PTY (§3.3 shell input path). */
  async writeSessionInput(sessionId: string, data: Uint8Array): Promise<void> {
    // Route to the daemon's PTY input path keyed by session id (`writeStdin{sessionId}`). The bare
    // `writeStdin(string, ...)` form targets a *processId* — wrong for interactive sessions — so use
    // the session-targeted SDK helper.
    await this.#client.writeSessionInput(sessionId, data);
  }

  /** Resize a session's PTY (§3.3 window-change -> resizePty). */
  async resizePty(sessionId: string, cols: number, rows: number): Promise<void> {
    await this.#request({
      case: "resizePty",
      value: { sessionId, cols, rows },
    });
  }

  /** Deliver a signal to an interactive session's leader, through its session. */
  async signalSession(sessionId: DaemonSessionId, signal: DaemonSignal): Promise<void> {
    await this.#client.signalSession(sessionId, signal);
  }

  /** Deliver a signal to a process (an exec), through the daemon's process registry. */
  async signalProcess(processId: DaemonProcessId, signal: DaemonSignal): Promise<void> {
    await this.#client.signalProcess(processId, signal);
  }

  /**
   * Close a session: sealantd hangs up its terminal, and kills its leader if it is still running
   * moments later. Teardown also happens when the control connection drops.
   */
  async closeSession(sessionId: string): Promise<void> {
    await this.#request({ case: "closeSession", value: { sessionId } });
  }

  /**
   * Kill a process (an exec) and its process group, as sealantd does to every attached exec when
   * its control connection drops.
   */
  async killProcess(processId: string): Promise<void> {
    await this.#request({ case: "killProcess", value: { processId } });
  }

  /** Open a direct-TCP forward to `host:port` as a byte channel (§3.3 direct-tcpip -> openForward). */
  async openForward(
    host: string,
    port: number,
    executionId?: string,
  ): Promise<{ result: ForwardOpened; channel: Channel }> {
    return this.#client.openForward({
      host,
      port,
      protocol: "tcp",
      ...(executionId === undefined ? {} : { executionId }),
    });
  }

  /** Open an SFTP subsystem byte channel (§3.3 subsystem:sftp -> openSftp). */
  async openSftp(options?: {
    readonly cwd?: string;
    readonly executionId?: string;
    /** The Linux user the sftp-server runs as (a daemon that names `sftp.user`); absent: root. */
    readonly user?: string;
  }): Promise<{ result: SftpOpened; channel: Channel }> {
    return this.#client.openSftp({
      ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options?.executionId === undefined ? {} : { executionId: options.executionId }),
      ...(options?.user === undefined ? {} : { user: options.user }),
    });
  }

  /** Close the control connection and, transitively, every daemon channel it owns (§0.3). */
  close(): void {
    this.#client.close();
    this.#transport.close();
  }

  /**
   * Attach (interactive) to a new session from its journal's first record: with the connection's
   * output window when the session was opened paced, and with none otherwise (see `openShell`).
   */
  async #attachSession(
    sessionId: string,
    paced: boolean,
  ): Promise<{ result: StreamAttached; channel: Channel }> {
    return this.#client.attachSession(sessionId, {
      mode: AttachMode.INTERACTIVE,
      fromSequence: 0n,
      outputWindowBytes: paced ? OUTPUT_WINDOW_BYTES : 0,
    });
  }

  /**
   * Drive a non-channel command via the SDK's low-level `request()` and return its result, for the
   * caller to narrow by case. Errors surface as the SDK's `SealantError`.
   */
  async #request(
    command: Parameters<SealantClient["request"]>[0],
  ): Promise<CommandResult["result"]> {
    const response = await this.#client.request(command);
    const outcome = response.outcome?.outcome;
    if (outcome?.case === "error") {
      const error = outcome.value;
      throw new Error(error.message || `control error (${String(error.code)})`);
    }
    if (outcome?.case !== "ok") {
      throw new Error("control response had no outcome");
    }
    return outcome.value.result;
  }
}
