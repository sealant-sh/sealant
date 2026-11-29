import { setTimeout as sleep } from "node:timers/promises";

/** Waits `ms`, or less when `signal` aborts first; never rejects. */
export const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  sleep(ms, undefined, signal === undefined ? undefined : { signal }).catch(() => undefined);
