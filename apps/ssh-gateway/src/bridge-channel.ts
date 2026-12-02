import type { Channel } from "@sealant/runtime-client";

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

/** The side of an ssh2 `ServerChannel` the bridge drives. */
export interface SshChannelSide {
  write(data: Buffer): boolean;
  end(): unknown;
  exit(status: number): void;
  exit(signalName: string, coreDumped?: boolean, message?: string): void;
  pause(): unknown;
  resume(): unknown;
  on(event: "data", listener: (data: Buffer) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
}

/**
 * Where the client's bytes go: `"channel"` writes them to the daemon channel itself; a function
 * takes them instead (an exec-attach or session channel takes no input, so stdin travels as
 * control requests).
 */
export type ClientDataSink = "channel" | ((data: Uint8Array) => void);

/**
 * Close a daemon channel from inside an ssh2 event handler, where a throw would end the process.
 * Ending or destroying a channel sends a frame, which throws once its connection has closed; the
 * channel then closes with the connection anyway.
 */
const closeQuietly = (close: () => void): void => {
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
 * Bridge an SSH `ServerChannel` to a daemon byte `Channel`: inbound daemon bytes -> client channel,
 * client bytes -> `clientData`.
 *
 * Teardown is asymmetric on purpose (SSH half-close semantics, gateway-spec §3.3):
 *   - The daemon channel's remote `End` is the authoritative end-of-stream. We relay the exit status
 *     (exec/shell) and then `end()` the SSH channel.
 *   - On client EOF (`end` event) we only HALF-close the daemon channel (`channel.end()`): the client
 *     has nothing more to send, but the daemon's remaining output + its `End`/exit status must still
 *     arrive. We do NOT full-close here — that would drop the tail of `ssh host cmd` output.
 *   - Only on the SSH channel fully closing (`close` event) do we `destroy()` the daemon channel, a
 *     real local teardown that releases it from the demux table.
 */
export const bridgeChannel = (input: {
  readonly sshChannel: SshChannelSide;
  readonly channel: Channel;
  readonly clientData: ClientDataSink;
  /** Client EOF beyond the channel half-close — exec paths close the process stdin here. */
  readonly onClientEof?: () => void;
  /** Whether to translate the daemon `End.exit_code`/`signal` into an SSH exit (exec/shell only). */
  readonly relayExit: boolean;
}): void => {
  const { sshChannel, channel, onClientEof, relayExit } = input;
  const onClientData =
    input.clientData === "channel" ? writeToChannel(sshChannel, channel) : input.clientData;

  // Pump inbound daemon bytes -> SSH client, THEN relay the exit/close. The ordering here is
  // load-bearing: the `for await` loop only completes after the channel iterator has yielded every
  // queued inbound chunk (the daemon's `StreamEnd` first drains `#inbound`, then ends the iterator).
  // Only once the last byte has been handed to `sshChannel.write` do we relay the exit status and
  // `end()` the SSH side. Doing the exit/`end()` off `channel.closed` instead RACES the pump: for a
  // short final payload (e.g. a 35-byte HTTP body) `closed` can resolve and close the SSH channel
  // before the trailing data chunk is flushed, truncating the response. (`channel.closed` resolving
  // does NOT imply inbound is drained — `#inbound` may still hold queued chunks.)
  void (async () => {
    try {
      for await (const chunk of channel) {
        sshChannel.write(Buffer.from(chunk));
      }
    } catch {
      // Iteration ends on close; the close cause is read from `channel.closeCause` below.
    }

    // The pump has drained: every inbound byte is now flushed to the SSH client. Read why the channel
    // closed (set by the iterator completing) and relay the exit status before closing the SSH side.
    const cause = channel.closeCause;
    if (relayExit && cause?.kind === "remote") {
      const { exitCode, signal } = cause.end;
      if (typeof signal === "number" && SIGNAL_NAMES[signal] !== undefined) {
        // Process died from a signal: relay a proper SSH `exit-signal`.
        sshChannel.exit(SIGNAL_NAMES[signal], false, cause.end.error ?? "");
      } else if (typeof exitCode === "number") {
        sshChannel.exit(exitCode);
      } else if (typeof signal === "number") {
        // Unknown signal number: fall back to a non-zero exit-status so the client sees failure.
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
  // Only end the daemon channel when client bytes travel on the channel itself (`"channel"`):
  // on exec paths where stdin travels via `writeStdin` / `closeStdin` control requests, sending
  // a channel End to a daemon with `exec.attach-stdin.v1` closes process stdin directly and can
  // race ahead of queued `writeStdin` requests.
  sshChannel.on("end", () => {
    onClientEof?.();
    if (input.clientData === "channel" && !channel.isOutboundClosed) {
      closeQuietly(() => channel.end());
    }
  });
  // SSH channel fully gone: full local teardown of the daemon channel.
  sshChannel.on("close", () => {
    if (!channel.isClosed) {
      closeQuietly(() => channel.destroy());
    }
  });
};
