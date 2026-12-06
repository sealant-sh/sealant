/**
 * `watchExits`: container exits as the daemon announces them over `docker events`.
 */

import type { RuntimeAdapterExitWatch, RuntimeAdapterExitWatchInput } from "../runtime-adapter.js";
import { EVENT_STREAM_RECONNECT_MAX_MS, EVENT_STREAM_RECONNECT_MIN_MS } from "./config.js";
import type { DockerAdapterContext } from "./context.js";
import { isRecord } from "./errors.js";
import type { DockerEventStream } from "./types.js";

/**
 * One `docker events --format '{{json .}}'` line as an exit event, or undefined when the line is
 * not a container `die` for one of this adapter's containers (the stream is filtered daemon-side,
 * but a line is still checked structurally before it is trusted). The exit code rides
 * `Actor.Attributes.exitCode` as a string.
 */
export interface DockerDieEvent {
  readonly resourceId: string;
  readonly exitCode: number | undefined;
}

export const parseDockerDieEvent = (
  line: string,
  namePrefix: string,
): DockerDieEvent | undefined => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.Type !== "container" || parsed.Action !== "die") {
    return undefined;
  }
  const actor = isRecord(parsed.Actor) ? parsed.Actor : undefined;
  const attributes = actor !== undefined && isRecord(actor.Attributes) ? actor.Attributes : {};
  const resourceId =
    typeof actor?.ID === "string" && actor.ID.length > 0
      ? actor.ID
      : typeof parsed.id === "string" && parsed.id.length > 0
        ? parsed.id
        : undefined;
  if (resourceId === undefined) return undefined;
  const name = attributes.name;
  if (typeof name !== "string" || !name.startsWith(namePrefix)) return undefined;
  const exitCodeRaw = attributes.exitCode;
  const exitCode =
    typeof exitCodeRaw === "string" && /^\d+$/.test(exitCodeRaw) ? Number(exitCodeRaw) : undefined;
  return { resourceId, exitCode };
};

/**
 * Container exits as the daemon announces them: one long-lived `docker events` stream filtered
 * to container `die`, restricted to this adapter's name prefix (and to `resourceIds` when
 * given), reconnected with backoff when it drops (a daemon restart ends it). Exits announced
 * while the stream is down are not replayed — the reconciler's poll covers them.
 */
export const openExitWatch = (
  ctx: DockerAdapterContext,
  input: RuntimeAdapterExitWatchInput,
): RuntimeAdapterExitWatch => {
  const args = [
    "events",
    "--filter",
    "type=container",
    "--filter",
    "event=die",
    "--format",
    "{{json .}}",
  ];
  const namePrefix = `${ctx.containerNamePrefix}-`;
  const wanted = input.resourceIds === undefined ? undefined : new Set(input.resourceIds);
  let closed = false;
  let stream: DockerEventStream | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let backoffMs = EVENT_STREAM_RECONNECT_MIN_MS;

  const open = (): void => {
    if (closed) return;
    stream = ctx.eventStreamOpener({
      args,
      onLine: (line) => {
        // A line proves the stream is healthy; the next drop retries promptly again.
        backoffMs = EVENT_STREAM_RECONNECT_MIN_MS;
        const event = parseDockerDieEvent(line, namePrefix);
        if (event === undefined || (wanted !== undefined && !wanted.has(event.resourceId))) {
          return;
        }
        input.onExit({
          resourceId: event.resourceId,
          result:
            event.exitCode === undefined
              ? { state: "exited" }
              : { state: "exited", exitCode: event.exitCode },
        });
      },
      onEnd: (error) => {
        stream = undefined;
        if (closed) return;
        if (error !== undefined) input.onError?.(error);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          open();
        }, backoffMs);
        reconnectTimer.unref();
        backoffMs = Math.min(backoffMs * 2, EVENT_STREAM_RECONNECT_MAX_MS);
      },
    });
  };
  open();

  return {
    close: () => {
      closed = true;
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      stream?.kill();
      stream = undefined;
    },
  };
};
