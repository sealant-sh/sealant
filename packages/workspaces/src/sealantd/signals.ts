/**
 * Signals and the ids they are sent to, as sealantd takes them.
 *
 * sealant's public API names a signal by its POSIX number on Linux (2 = SIGINT, 15 = SIGTERM).
 * sealantd's wire `Signal` enum numbers them its own way (TERM = 4, KILL = 5) and refuses a value
 * it does not know, so a POSIX number passed straight through reaches the wrong signal or none.
 * {@link daemonSignalFromPosix} is the one place a POSIX number becomes a wire value, and the
 * runtime adapter takes only a {@link DaemonSignal}, so the two cannot be mixed up.
 *
 * sealantd keeps interactive sessions and processes in separate registries: a session's leader
 * is signalled through the session (`signalSession`), never through its process id. The two ids
 * are branded so one cannot be passed where the other belongs.
 */
import { Signal } from "@sealant/runtime-protocol";
import { Brand } from "effect";

/** A signal as sealantd's wire enum numbers it, never a POSIX number. */
export type DaemonSignal = Brand.Branded<Signal, "DaemonSignal">;
const daemonSignal = Brand.nominal<DaemonSignal>();

/** A session id sealantd assigned (its `SessionRegistry` key). */
export type DaemonSessionId = Brand.Branded<string, "DaemonSessionId">;
export const DaemonSessionId = Brand.nominal<DaemonSessionId>();

/** A process id sealantd assigned (its `ProcessRegistry` key). */
export type DaemonProcessId = Brand.Branded<string, "DaemonProcessId">;
export const DaemonProcessId = Brand.nominal<DaemonProcessId>();

/** The signals sealantd delivers, by name. */
export const DaemonSignals = {
  HUP: daemonSignal(Signal.HUP),
  INT: daemonSignal(Signal.INT),
  QUIT: daemonSignal(Signal.QUIT),
  KILL: daemonSignal(Signal.KILL),
  USR1: daemonSignal(Signal.USR1),
  USR2: daemonSignal(Signal.USR2),
  TERM: daemonSignal(Signal.TERM),
  CONT: daemonSignal(Signal.CONT),
  STOP: daemonSignal(Signal.STOP),
} as const satisfies Record<string, DaemonSignal>;

/** Each signal sealantd delivers, by its POSIX number on Linux. */
const BY_POSIX_NUMBER: ReadonlyMap<number, { readonly name: string; readonly wire: DaemonSignal }> =
  new Map([
    [1, { name: "SIGHUP", wire: DaemonSignals.HUP }],
    [2, { name: "SIGINT", wire: DaemonSignals.INT }],
    [3, { name: "SIGQUIT", wire: DaemonSignals.QUIT }],
    [9, { name: "SIGKILL", wire: DaemonSignals.KILL }],
    [10, { name: "SIGUSR1", wire: DaemonSignals.USR1 }],
    [12, { name: "SIGUSR2", wire: DaemonSignals.USR2 }],
    [15, { name: "SIGTERM", wire: DaemonSignals.TERM }],
    [18, { name: "SIGCONT", wire: DaemonSignals.CONT }],
    [19, { name: "SIGSTOP", wire: DaemonSignals.STOP }],
  ]);

/** The wire signal for a POSIX signal number, or undefined for one sealantd cannot deliver. */
export const daemonSignalFromPosix = (posix: number): DaemonSignal | undefined =>
  BY_POSIX_NUMBER.get(posix)?.wire;

/** The POSIX signals a caller may send, as `2 (SIGINT)`, for an error that refuses another. */
export const describeDeliverableSignals = (): string =>
  [...BY_POSIX_NUMBER].map(([number, { name }]) => `${String(number)} (${name})`).join(", ");
