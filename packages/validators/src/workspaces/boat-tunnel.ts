import { Schema, SchemaTransformation } from "effect";

import { Ipv4, StrictStruct, Uuid } from "../schema.js";
import { boatExecutionTargetSchema } from "./boat-run.js";

/** Canonical nonzero 32-byte WireGuard key. The last base64 character has two zero padding bits. */
export const boatWireGuardKeySchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/),
  Schema.makeFilter((value) => value !== "A".repeat(43) + "=" || "Invalid input"),
);

/**
 * The host ports a run's gateway is given, one each: published on the relay host address alone and
 * reached only by sealant's own carrier, so no firewall names them. They sit above Linux's default
 * ephemeral range (32768 to 60999): a port in that range can already be the source port of an
 * outbound socket on the host (sealant's own carrier to another gateway is one), and the gateway
 * that was reserved it could then never bind it.
 */
export const BOAT_TUNNEL_PORTS = { first: 61000, last: 61511 } as const;
/**
 * The sixteen ports of the tunnel's first allocator, from when each had to be opened to the
 * Internet for VMs to dial. No longer handed out; a reservation that holds one stays valid until
 * its run ends.
 */
export const BOAT_TUNNEL_LEGACY_PORTS = { first: 40000, last: 40015 } as const;
const within = (range: { readonly first: number; readonly last: number }, port: number) =>
  port >= range.first && port <= range.last;

/** Stable operator-owned identity for the Docker host, shared across deployments on that host. */
export const boatTunnelBindingSchema = StrictStruct({
  target: boatExecutionTargetSchema,
  gatewayHostId: Uuid.pipe(Schema.decode(SchemaTransformation.toLowerCase())),
});
/** A reservation does not authorize resource access or guest admission. */
export type BoatTunnelBinding = typeof boatTunnelBindingSchema.Type;

/** Ciphertext only. Both private keys are sealed together under the complete reservation context. */
export const boatTunnelMaterialSchema = StrictStruct({
  gatewayPublicKey: boatWireGuardKeySchema,
  guestPublicKey: boatWireGuardKeySchema,
  sealedKeys: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
}).check(
  Schema.makeFilter((value) => value.gatewayPublicKey !== value.guestPublicKey || "Invalid input"),
);
/** Private persisted key custody, never a public API projection. */
export type BoatTunnelMaterial = typeof boatTunnelMaterialSchema.Type;

/** Public immutable setup intent. Reconciliation must not silently change a guest's network. */
export const boatNetworkIntentSchema = StrictStruct({
  epoch: Schema.Int.check(
    Schema.isGreaterThan(0),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
  operationId: Uuid,
  /**
   * The gateway's public address a VM dialled, from when a tunnel could be dialled over UDP.
   * Never written now and never read: it is kept so a reservation made before the upgrade still
   * parses, and its run can still be reconciled and closed.
   */
  endpoint: Schema.optional(Ipv4),
  subnet: Schema.String.check(
    Schema.isPattern(/^[0-9.]+\/27$/),
    Schema.makeFilter((value) => {
      const [address, prefix] = value.split("/");
      return (
        (prefix === "27" &&
          Schema.is(Ipv4)(address) &&
          Number(address?.split(".").at(-1)) % 32 === 0 &&
          (address?.startsWith("10.") ||
            address?.startsWith("192.168.") ||
            (address?.startsWith("172.") &&
              Number(address.split(".")[1]) >= 16 &&
              Number(address.split(".")[1]) <= 31))) ||
        "Invalid input"
      );
    }),
  ),
});
/** Frozen before the first gateway or guest setup request. */
export type BoatNetworkIntent = typeof boatNetworkIntentSchema.Type;

/** One port and key pair per execution. Only positively completed canonical close releases it. */
export const boatTunnelReservationSchema = StrictStruct({
  binding: boatTunnelBindingSchema,
  reservationId: Uuid.pipe(Schema.decode(SchemaTransformation.toLowerCase())),
  listenPort: Schema.Int.check(
    Schema.makeFilter(
      (port) =>
        within(BOAT_TUNNEL_PORTS, port) ||
        within(BOAT_TUNNEL_LEGACY_PORTS, port) ||
        "Invalid input",
    ),
  ),
  material: Schema.NullOr(boatTunnelMaterialSchema),
  network: Schema.optional(boatNetworkIntentSchema),
  updates: Schema.optional(
    Schema.Array(Uuid).check(
      Schema.isMaxLength(16),
      Schema.makeFilter((ids) => new Set(ids).size === ids.length || "Invalid input"),
    ),
  ),
  closeId: Schema.optional(Uuid),
  removal: Schema.optional(
    StrictStruct({
      id: Schema.String.check(Schema.isPattern(/^bdop_[a-f0-9]{32}$/)),
      completed: Schema.Boolean,
    }),
  ),
  released: Schema.optional(Schema.Literal(true)),
  aborted: Schema.optional(Schema.Literal(true)),
  /** Released because Boat positively no longer has the guest (its observation is absent). */
  absent: Schema.optional(Schema.Literal(true)),
}).check(
  Schema.makeFilter((record) => {
    const issues: Array<Schema.FilterIssue> = [];

    if (
      (record.closeId !== undefined && (record.updates?.length ?? 0) !== 0) ||
      (record.removal !== undefined && record.closeId === undefined) ||
      (record.aborted === true && (record.closeId === undefined || record.removal !== undefined)) ||
      (record.absent === true && record.closeId === undefined) ||
      (record.released === true &&
        record.removal?.completed !== true &&
        record.aborted !== true &&
        record.absent !== true)
    )
      issues.push("Invalid tunnel close state");

    return issues;
  }),
);
/** Parsed durable reservation. Null material holds its port until key installation resumes. */
export type BoatTunnelReservation = typeof boatTunnelReservationSchema.Type;
