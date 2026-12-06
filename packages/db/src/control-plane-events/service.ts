import { controlPlaneEventSchema, PersonId } from "@sealant/api-contracts";
import { Context, type Effect, Schema, type Scope, type Stream } from "effect";

/** The NOTIFY channel the control-plane event triggers send on (migration `control_plane_events`). */
export const CONTROL_PLANE_EVENTS_CHANNEL = "sealant_control_plane_events";

/**
 * An access token was revoked (migration `access_token_revoked_event`): a connection admitted on it
 * ends. Internal to the control plane, so `GET /v1/events` never sends it.
 */
export const accessTokenRevokedEventSchema = Schema.Struct({
  type: Schema.Literal("access_token.revoked"),
  tokenId: Schema.String.check(Schema.isNonEmpty()),
  ownerUserId: PersonId,
  /** ISO-8601: when the revocation was written. */
  updatedAt: Schema.String,
});
export type AccessTokenRevokedEvent = typeof accessTokenRevokedEventSchema.Type;

/**
 * A paired compute node was revoked (migration `compute_nodes`): every API process holding an
 * active WebSocket for that node closes it with 4001 at once. Internal to the control plane, so
 * `GET /v1/events` never sends it.
 */
export const computeNodeRevokedEventSchema = Schema.Struct({
  type: Schema.Literal("compute_node.revoked"),
  nodeId: Schema.String.check(Schema.isNonEmpty()),
  ownerUserId: PersonId,
  /** ISO-8601: when the revocation was written. */
  updatedAt: Schema.String,
});
export type ComputeNodeRevokedEvent = typeof computeNodeRevokedEventSchema.Type;

/**
 * A paired compute node connected on a control-plane replica with a new connection id: any other
 * API process still holding an older socket for that node closes it with 1012 without marking the
 * node offline. Internal to the control plane, so `GET /v1/events` never sends it.
 */
export const computeNodeConnectedEventSchema = Schema.Struct({
  type: Schema.Literal("compute_node.connected"),
  nodeId: Schema.String.check(Schema.isNonEmpty()),
  ownerUserId: PersonId,
  connectionId: Schema.String.check(Schema.isNonEmpty()),
  /** ISO-8601: when the connection was recorded. */
  updatedAt: Schema.String,
});
export type ComputeNodeConnectedEvent = typeof computeNodeConnectedEventSchema.Type;

/** What the bus carries: the public control-plane events and the control plane's own. */
export const controlPlaneBusEventSchema = Schema.Union([
  ...controlPlaneEventSchema.members,
  accessTokenRevokedEventSchema,
  computeNodeRevokedEventSchema,
  computeNodeConnectedEventSchema,
]);
export type ControlPlaneBusEvent = typeof controlPlaneBusEventSchema.Type;

/** Returns true for internal bus events that `GET /v1/events` must never forward to clients. */
export const isInternalControlPlaneBusEvent = (
  event: ControlPlaneBusEvent,
): event is AccessTokenRevokedEvent | ComputeNodeRevokedEvent | ComputeNodeConnectedEvent =>
  event.type === "access_token.revoked" ||
  event.type === "compute_node.revoked" ||
  event.type === "compute_node.connected";

export interface Interface {
  /**
   * Subscribes for as long as the scope lives, and answers the events from then on, every owner's
   * (a caller filters them). Nothing is replayed. A subscriber that falls more than 1024 events
   * behind loses the oldest, and hears `resync` `lagged` before the next event it takes. The
   * stream starts with `resync` `subscribed`, and carries `resync` `listen-lost` and
   * `listen-resumed` around any time the process was not listening.
   */
  readonly subscribe: Effect.Effect<Stream.Stream<ControlPlaneBusEvent>, never, Scope.Scope>;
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
    readonly publish: (event: ControlPlaneBusEvent) => Effect.Effect<void>;
    /** How many subscriptions are open now. */
    readonly subscribers: Effect.Effect<number>;
  }
>()("@sealant/db/control-plane-events/ControlPlaneEventBus/Test") {}
