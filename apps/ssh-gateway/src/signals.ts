/**
 * An SSH client's `signal` request (Ctrl-C, `kill` through the channel), delivered to what the
 * channel runs. sealantd keeps interactive sessions and processes apart: a shell's leader is
 * signalled through its session, an exec's through its process. ssh2 names the signal (`INT`);
 * sealantd takes its own wire value, never the POSIX number.
 */
import {
  DaemonProcessId,
  DaemonSessionId,
  type DaemonSignal,
  daemonSignalFromPosix,
} from "@sealant/workspaces";

import { SIGNAL_NUMBERS } from "./bridge-channel.js";

/** What delivers a signal: the control client, or a test's recording. */
export interface SignalTarget {
  readonly signalSession: (sessionId: DaemonSessionId, signal: DaemonSignal) => Promise<void>;
  readonly signalProcess: (processId: DaemonProcessId, signal: DaemonSignal) => Promise<void>;
}

/** The wire signal for an SSH signal name (`INT` or `SIGINT`), or undefined for one sealantd lacks. */
export const daemonSignalFromSshName = (name: string): DaemonSignal | undefined => {
  const posix = SIGNAL_NUMBERS[name.replace(/^SIG/, "")];
  return posix === undefined ? undefined : daemonSignalFromPosix(posix);
};

/**
 * Delivers the named signal to the channel's shell session, else its exec process, and answers the
 * delivery; undefined, with nothing sent, for a signal sealantd cannot deliver or a channel that
 * runs nothing yet.
 */
export const forwardSshSignal = (
  target: SignalTarget,
  name: string,
  running: {
    readonly shell?: { readonly sessionId: string } | undefined;
    readonly exec?: { readonly processId: string } | undefined;
  },
): Promise<void> | undefined => {
  const signal = daemonSignalFromSshName(name);
  if (signal === undefined) return undefined;
  if (running.shell !== undefined) {
    return target.signalSession(DaemonSessionId(running.shell.sessionId), signal);
  }
  if (running.exec !== undefined) {
    return target.signalProcess(DaemonProcessId(running.exec.processId), signal);
  }
  return undefined;
};
