/**
 * `SealantEvents`: the control plane's push channel, `GET /v1/events`, as a `Stream`, and the
 * wake-up every SDK wait is built on.
 *
 * An event is a pointer, never the state: it says which record changed, and the caller reads the
 * record. `resync` says events may have been missed (the stream (re)subscribed, or the control
 * plane lost its database listen): re-read whatever you wait on.
 */
import type { ControlPlaneEvent } from "@sealant/api-contracts";
import { Context, type Duration, type Effect, type Scope, type Stream } from "effect";

import type { SealantStreamRefusedError } from "../errors.js";

/** Which events a stream carries. Each id given narrows it; `resync` is always sent. */
export interface EventFilter {
  /** Whose events. Default: `ActingOwner`, else the configured owner. */
  readonly ownerUserId?: string | undefined;
  /** The workspace's events and those of its runs and sessions. */
  readonly workspaceId?: string | undefined;
  /** The run's events and those of its sessions. */
  readonly runId?: string | undefined;
  /** The session's events. */
  readonly sessionId?: string | undefined;
}

/** How long {@link Wakeups.next} waits before the caller reads again. */
export interface WakeOptions {
  /** While changes are not pushed (no push channel, a cut, a lost listen): read again after this. */
  readonly poll: Duration.Input;
  /** Read again after this whatever happens: a deadline the caller keeps. */
  readonly atMost?: Duration.Input | undefined;
}

/**
 * When to read again. A wait reads the state it waits on, then calls `next` and reads again when
 * it returns, until the state is what it waited for.
 */
export interface Wakeups {
  /**
   * Returns on the next matching change or `resync`, after `poll` while changes are not being
   * pushed, after `atMost` regardless, and otherwise after a long safety interval, so a wait never
   * depends on one event arriving.
   */
  readonly next: (options: WakeOptions) => Effect.Effect<void>;
  /** Whether changes are being pushed right now. */
  readonly pushed: Effect.Effect<boolean>;
}

export interface SealantEventsShape {
  /**
   * Every matching event, for as long as the stream is consumed. A cut connection reconnects with
   * jittered exponential backoff (reset once an event arrives), and each new connection starts
   * with `resync` (`subscribed`). Fails only when the control plane refuses the stream outright:
   * `404` from one older than it, `401`/`403` for a key that may not read events.
   */
  readonly stream: (
    filter?: EventFilter,
  ) => Stream.Stream<ControlPlaneEvent, SealantStreamRefusedError>;
  /**
   * Subscribes for the scope's lifetime and returns once the subscription is live (or has not
   * come up within two seconds), so no change made after it returns is missed. With no push
   * channel at all, `next` falls back to `poll`.
   */
  readonly watch: (filter?: EventFilter) => Effect.Effect<Wakeups, never, Scope.Scope>;
}

export class SealantEvents extends Context.Service<SealantEvents, SealantEventsShape>()(
  "@sealant/sdk/effect/events/SealantEvents",
) {}
