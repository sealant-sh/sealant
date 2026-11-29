import type { ControlPlaneEvent } from "@sealant/api-contracts";
import { Context, type Effect, type Scope, type Stream } from "effect";

/** The NOTIFY channel the control-plane event triggers send on (migration `control_plane_events`). */
export const CONTROL_PLANE_EVENTS_CHANNEL = "sealant_control_plane_events";

export interface Interface {
  /**
   * Subscribes for as long as the scope lives, and answers the events from then on, every owner's
   * (a caller filters them). Nothing is replayed. A subscriber that falls more than 1024 events
   * behind loses the oldest. The stream starts with `resync` `subscribed`, and carries `resync`
   * `listen-lost` and `listen-resumed` around any time the process was not listening.
   */
  readonly subscribe: Effect.Effect<Stream.Stream<ControlPlaneEvent>, never, Scope.Scope>;
}

/**
 * The control-plane events of this process: one LISTEN on {@link CONTROL_PLANE_EVENTS_CHANNEL}
 * shared by every subscriber, reconnecting when it is lost.
 */
export class ControlPlaneEventBus extends Context.Service<ControlPlaneEventBus, Interface>()(
  "@sealant/db/control-plane-events/ControlPlaneEventBus",
) {}

/** Drives {@link ControlPlaneEventBus}'s memory implementation in tests. */
export class ControlPlaneEventBusTest extends Context.Service<
  ControlPlaneEventBusTest,
  {
    /** Sends `event` to every subscriber, as a NOTIFY would. */
    readonly publish: (event: ControlPlaneEvent) => Effect.Effect<void>;
    /** How many subscriptions are open now. */
    readonly subscribers: Effect.Effect<number>;
  }
>()("@sealant/db/control-plane-events/ControlPlaneEventBus/Test") {}
