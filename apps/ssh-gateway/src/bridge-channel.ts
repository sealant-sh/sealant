import { type Channel, ChannelOverflowError } from "@sealant/runtime-client";

// POSIX signal names (as ssh2 delivers them, e.g. "INT") -> their POSIX numbers on Linux. Covers the
// signals an interactive client realistically sends (Ctrl-C, Ctrl-\, kill, ...); `signals.ts` turns
// one into the daemon's wire value.
export const SIGNAL_NUMBERS: Record<string, number> = {
  HUP: 1,
  INT: 2,
  QUIT: 3,
  ILL: 4,
  TRAP: 5,
  ABRT: 6,
  BUS: 7,
  FPE: 8,
  KILL: 9,
  USR1: 10,
  SEGV: 11,
  USR2: 12,
  PIPE: 13,
  ALRM: 14,
  TERM: 15,
  CONT: 18,
  STOP: 19,
  TSTP: 20,
};

// Reverse map (daemon `StreamEnd.signal` number -> POSIX name) so we can relay a process that died
// from a signal as a proper SSH `exit-signal` rather than collapsing it into a numeric exit-status.
const SIGNAL_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(SIGNAL_NUMBERS).map(([name, number]) => [number, name]),
);

/**
 * One way out to the SSH client, its output or its stderr: `write` answers false once the client is
 * behind (its SSH window is spent and ssh2 holds the rest), and `drain` says it caught up.
 */
export interface SshOutput {
  /** False once ssh2 ended it (the client closed the channel): a write then would be an error. */
  readonly writable: boolean;
  write(data: Buffer | string): boolean;
  once(event: "drain", listener: () => void): unknown;
  removeListener(event: "drain", listener: () => void): unknown;
}

/**
 * The client's stderr. ssh2 holds up to 2 MiB of it past the client's SSH window while `write` still
 * answers true, and sends none of that once the channel closes: `end` it and wait for `finish`
 * before the channel's own end.
 */
export interface SshStderr extends SshOutput {
  end(): unknown;
  once(event: "drain" | "finish", listener: () => void): unknown;
  removeListener(event: "drain" | "finish", listener: () => void): unknown;
}

/** The side of an ssh2 `ServerChannel` the bridge drives. */
export interface SshChannelSide extends SshOutput {
  readonly stderr: SshStderr;
  end(): unknown;
  exit(status: number): void;
  exit(signalName: string, coreDumped?: boolean, message?: string): void;
  pause(): unknown;
  resume(): unknown;
  on(event: "data", listener: (data: Buffer) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
  once(event: "drain" | "close" | "error", listener: () => void): unknown;
  removeListener(event: "drain" | "close" | "error", listener: () => void): unknown;
}

/**
 * Where the client's bytes go, and what the client's EOF does:
 *
 * - `"channel"`: written to the daemon channel itself, with its flow control; EOF half-closes the
 *   channel. An SFTP or forward channel, and an exec on a sealantd that names
 *   `exec.attach-stdin.v1`, take input this way.
 * - a function: each chunk goes as its own control request (`writeStdin`), answered when it lands;
 *   `onClientEof` runs once every chunk sent before it has been answered. A PTY session takes input
 *   this way, and an exec on an older sealantd, whose exec channel takes no input.
 */
export type ClientDataSink =
  | { readonly clientData: "channel" }
  | {
      readonly clientData: (data: Uint8Array) => Promise<void>;
      /** Exec paths close the process's stdin here. */
      readonly onClientEof?: () => Promise<void>;
    };

/**
 * Control requests one SSH channel keeps unanswered before it pauses the client. sealantd runs at
 * most 256 requests at once per connection and refuses the rest, so this stays well under it even
 * with several channels streaming on one connection.
 */
const MAX_UNANSWERED = 32;
/** Unanswered requests a paused channel waits to fall to before it takes more from the client. */
const RESUME_AT = 16;

/**
 * Close a daemon channel from inside an ssh2 event handler, where a throw would end the process.
 * Ending or destroying a channel sends a frame, which throws once its connection has closed; the
 * channel then closes with the connection anyway.
 */
export const closeQuietly = (close: () => void): void => {
  try {
    close();
  } catch {
    // The connection is gone, and the channel with it.
  }
};

/**
 * Write the client's bytes to the daemon channel. This runs inside ssh2's `data` handler, where a
 * throw is uncaught and ends the whole gateway process, so nothing here throws:
 *
 * - bytes that arrive after the workspace side closed the channel are dropped; the pump has seen
 *   (or is about to see) the channel's end and ends the SSH channel;
 * - a write the connection refuses (it is going) tears the channel down, which ends the pump and
 *   with it the SSH channel;
 * - while the connection's outbound buffer is full the SSH channel is paused, so a fast client
 *   waits on its SSH window instead of growing the buffer, and resumed once it drains (or the
 *   connection can take no more writes, when there is nothing left to wait for).
 */
const writeToChannel = (sshChannel: SshChannelSide, channel: Channel) => {
  let paused = false;
  return (data: Uint8Array) => {
    if (channel.isOutboundClosed) return;
    let accepted: boolean;
    try {
      accepted = channel.write(data);
    } catch {
      closeQuietly(() => channel.destroy());
      return;
    }
    if (accepted || paused) return;
    paused = true;
    sshChannel.pause();
    void channel
      .drained()
      .finally(() => {
        paused = false;
        sshChannel.resume();
      })
      .catch(() => undefined);
  };
};

/**
 * Send the client's bytes as control requests, keeping at most {@link MAX_UNANSWERED} unanswered:
 * past that the SSH channel is paused, so a client streaming a large file waits on its SSH window
 * instead of sending more requests than sealantd takes (it refuses the excess, which would cut
 * chunks out of the middle of the stream). A refused request (the process or the connection has
 * gone) is dropped here: this runs inside ssh2's `data` handler, where nothing may throw.
 */
const writeThroughRequests = (
  sshChannel: SshChannelSide,
  send: (data: Uint8Array) => Promise<void>,
) => {
  const unanswered = new Set<Promise<void>>();
  let paused = false;
  const answered = (request: Promise<void>) => {
    unanswered.delete(request);
    if (paused && unanswered.size <= RESUME_AT) {
      paused = false;
      sshChannel.resume();
    }
  };
  return {
    write: (data: Uint8Array) => {
      const request: Promise<void> = send(data).then(
        () => answered(request),
        () => answered(request),
      );
      unanswered.add(request);
      if (!paused && unanswered.size >= MAX_UNANSWERED) {
        paused = true;
        sshChannel.pause();
      }
    },
    /** Resolves once every request sent so far has been answered. */
    allAnswered: async () => {
      await Promise.all(unanswered);
    },
  };
};

/**
 * Resolves once `output` has room again, or once the SSH channel closes or fails, when no `drain`
 * will come.
 */
const roomOrGone = (output: SshOutput, sshChannel: SshChannelSide): Promise<void> =>
  new Promise((resolve) => {
    const done = () => {
      output.removeListener("drain", done);
      sshChannel.removeListener("close", done);
      sshChannel.removeListener("error", done);
      resolve();
    };
    output.once("drain", done);
    sshChannel.once("close", done);
    sshChannel.once("error", done);
  });

/**
 * Hand a daemon channel's bytes to one of the SSH channel's outputs, reading the next chunk only
 * once the client has taken the last. While the client is behind, the bytes wait unread in the
 * daemon channel, which holds at most its `maxInboundBytes` and then fails; ssh2 would otherwise
 * hold every byte the workspace sends a slow client, in the one process every connection shares.
 * Answers what ended the reading early, if anything did.
 */
const relayOutput = async (
  source: Channel,
  output: SshOutput,
  sshChannel: SshChannelSide,
  sshClosed: () => boolean,
): Promise<unknown> => {
  try {
    for await (const chunk of source) {
      // ssh2 ends both outputs as the client's close arrives, a moment before it reports the
      // close: a write then is emitted as an error nothing handles, which ends the process.
      if (!output.writable) return undefined;
      if (!output.write(Buffer.from(chunk)) && !sshClosed()) {
        await roomOrGone(output, sshChannel);
      }
    }
    return undefined;
  } catch (error) {
    // Iteration ends on close; the close cause is read from `channel.closeCause` after.
    return error;
  }
};

/**
 * Resolves once everything written to the client's stderr has been sent to it, or once the SSH
 * channel closes or fails, when it never will be. Ends stderr: nothing more is written to it.
 */
const stderrSent = (sshChannel: SshChannelSide, sshClosed: () => boolean): Promise<void> =>
  new Promise((resolve) => {
    const { stderr } = sshChannel;
    if (!stderr.writable || sshClosed()) {
      resolve();
      return;
    }
    const done = () => {
      stderr.removeListener("finish", done);
      sshChannel.removeListener("close", done);
      sshChannel.removeListener("error", done);
      resolve();
    };
    stderr.once("finish", done);
    sshChannel.once("close", done);
    sshChannel.once("error", done);
    stderr.end();
  });

/** Why sealantd ended `channel` early, when it named a reason (output may be missing). */
const remoteFailure = (channel: Channel | undefined): string | undefined => {
  const cause = channel?.closeCause;
  if (cause?.kind !== "remote") return undefined;
  const { error } = cause.end;
  return error === undefined || error === "" ? undefined : error;
};

/** Write a line for the person on the channel's stderr, unless the client has closed it. */
export const tellClient = (sshChannel: { readonly stderr: SshOutput }, text: string): void => {
  if (sshChannel.stderr.writable) sshChannel.stderr.write(text);
};

/** What the client reads when it fell so far behind that its output was dropped. */
const overflowNotice = (error: ChannelOverflowError) =>
  `\nsealant: this connection fell more than ${String(Math.round(error.maxInboundBytes / (1024 * 1024)))} MiB behind the workspace's output, so the rest was dropped and the command stopped.\n`;

/**
 * Bridge an SSH `ServerChannel` to a daemon byte `Channel`: inbound daemon bytes -> client channel,
 * client bytes -> `clientData`.
 *
 * Teardown is asymmetric on purpose (SSH half-close semantics, gateway-spec §3.3):
 *   - The daemon channel's remote `End` is the authoritative end-of-stream. We relay the exit status
 *     (exec/shell) and then `end()` the SSH channel.
 *   - On client EOF (`end` event) we at most HALF-close the daemon channel (`channel.end()`, when
 *     client bytes travel on it; see {@link ClientDataSink}): the client has nothing more to send,
 *     but the daemon's remaining output + its `End`/exit status must still arrive. We do NOT
 *     full-close here — that would drop the tail of `ssh host cmd` output.
 *   - Only on the SSH channel fully closing (`close` event) do we `destroy()` the daemon channel, a
 *     real local teardown that releases it from the demux table.
 */
export const bridgeChannel = (
  input: {
    readonly sshChannel: SshChannelSide;
    readonly channel: Channel;
    /**
     * An exec's stderr, on a channel of its own (a sealantd that names `exec.attach-stderr.v1`):
     * relayed to the client's stderr, and ended before `channel`'s `End` brings the exit.
     */
    readonly stderrChannel?: Channel | undefined;
    /** Whether to translate the daemon `End.exit_code`/`signal` into an SSH exit (exec/shell only). */
    readonly relayExit: boolean;
  } & ClientDataSink,
): void => {
  const { sshChannel, channel, stderrChannel, relayExit } = input;
  let sshClosed = false;
  const isSshClosed = () => sshClosed;
  let onClientData: (data: Uint8Array) => void;
  let onClientEof: () => void;
  if (input.clientData === "channel") {
    onClientData = writeToChannel(sshChannel, channel);
    // The channel's End follows every byte written on it: a sealantd with `exec.attach-stdin.v1`
    // closes the process's stdin on it, after the last byte.
    onClientEof = () => {
      if (!channel.isOutboundClosed) closeQuietly(() => channel.end());
    };
  } else {
    const requests = writeThroughRequests(sshChannel, input.clientData);
    const closeInput = input.onClientEof;
    onClientData = requests.write;
    // Stdin's close is a control request too: it goes once every chunk before it is answered.
    // The daemon channel stays open, because an exec channel's End would close stdin on a sealantd
    // with `exec.attach-stdin.v1`, ahead of chunks still on their way.
    onClientEof = () => {
      if (closeInput === undefined) return;
      void requests
        .allAnswered()
        .then(closeInput)
        .catch(() => undefined);
    };
  }

  // Pump inbound daemon bytes -> SSH client, THEN relay the exit/close. The ordering here is
  // load-bearing: the `for await` loop only completes after the channel iterator has yielded every
  // queued inbound chunk (the daemon's `StreamEnd` first drains `#inbound`, then ends the iterator).
  // Only once the last byte has been handed to `sshChannel.write` do we relay the exit status and
  // `end()` the SSH side. Doing the exit/`end()` off `channel.closed` instead RACES the pump: for a
  // short final payload (e.g. a 35-byte HTTP body) `closed` can resolve and close the SSH channel
  // before the trailing data chunk is flushed, truncating the response. (`channel.closed` resolving
  // does NOT imply inbound is drained — `#inbound` may still hold queued chunks.)
  // With stderr on a channel of its own, both pumps finish before the exit goes, so no trailing
  // stderr is cut off. One that fails takes the other down with it: what is left is not relayed.
  void (async () => {
    const stdout = relayOutput(channel, sshChannel, sshChannel, isSshClosed).then((error) => {
      if (error !== undefined && stderrChannel !== undefined) {
        closeQuietly(() => stderrChannel.destroy());
      }
      return error;
    });
    const stderr =
      stderrChannel === undefined
        ? undefined
        : relayOutput(stderrChannel, sshChannel.stderr, sshChannel, isSshClosed).then((error) => {
            if (error !== undefined) closeQuietly(() => channel.destroy());
            return error;
          });
    const failures = await Promise.all([stdout, stderr]);
    const overflow = failures.find((error) => error instanceof ChannelOverflowError);
    if (relayExit && overflow !== undefined) tellClient(sshChannel, overflowNotice(overflow));

    // The pump has drained: every inbound byte is now handed to ssh2. Read why the channel closed
    // (set by the iterator completing) to relay the exit status before closing the SSH side.
    const cause = channel.closeCause;
    const end = relayExit && cause?.kind === "remote" ? cause.end : undefined;
    // sealantd ended a stream with a reason, such as an attachment that fell behind the session's
    // journal, or stderr cut short while the output ended cleanly: output may be missing, so it
    // must not read as a clean exit.
    const failure =
      [...new Set([remoteFailure(channel), remoteFailure(stderrChannel)])]
        .filter((reason) => reason !== undefined)
        .join("; ") || undefined;
    const signalName =
      typeof end?.signal === "number" ? (SIGNAL_NAMES[end.signal] ?? undefined) : undefined;
    if (end !== undefined && signalName === undefined && failure !== undefined) {
      tellClient(sshChannel, `\nsealant: ${failure}\n`);
    }
    // ssh2 sends the exit at once but holds stderr past the client's window, and closing the
    // channel drops what it holds: the stderr tail goes first.
    await stderrSent(sshChannel, isSshClosed);
    if (end !== undefined) {
      const { exitCode, signal } = end;
      if (signalName !== undefined) {
        // Process died from a signal: relay a proper SSH `exit-signal`.
        sshChannel.exit(signalName, false, failure ?? "");
      } else if (typeof exitCode === "number" && (exitCode !== 0 || failure === undefined)) {
        sshChannel.exit(exitCode);
      } else if (failure !== undefined || typeof signal === "number") {
        // A cut-off stream, or an unknown signal number: a non-zero exit-status, so the client
        // sees failure.
        sshChannel.exit(1);
      }
    }
    sshChannel.end();
  })();

  // Client -> daemon. Forward bytes; the two teardown events map to the two close modes:
  sshChannel.on("data", (data: Buffer) => {
    onClientData(new Uint8Array(data));
  });
  // Client EOF: half-close outbound only. Inbound (daemon output + End/exit) keeps flowing.
  sshChannel.on("end", onClientEof);
  // SSH channel fully gone: full local teardown of the daemon channel.
  sshChannel.on("close", () => {
    sshClosed = true;
    if (!channel.isClosed) {
      closeQuietly(() => channel.destroy());
    }
    if (stderrChannel !== undefined && !stderrChannel.isClosed) {
      closeQuietly(() => stderrChannel.destroy());
    }
  });
};

/**
 * Accept the client's `direct-tcpip` channel once its forward has opened in the workspace, and
 * bridge the two. When ssh2 hands back no channel (the open was already answered), the forward is
 * destroyed, which has sealantd close it and its socket at once. Ending it would only half-close
 * it, and the socket would stay open for as long as whatever it reached kept its side open.
 */
export const bridgeForward = (
  acceptChannel: () => SshChannelSide | undefined,
  channel: Channel,
): void => {
  const sshChannel = acceptChannel();
  if (sshChannel === undefined) {
    closeQuietly(() => channel.destroy());
    return;
  }
  bridgeChannel({
    sshChannel,
    channel,
    clientData: "channel",
    relayExit: false,
  });
};
