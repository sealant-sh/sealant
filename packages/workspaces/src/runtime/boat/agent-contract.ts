import { IsoDateTime, StrictStruct, TrimmedNonEmpty } from "@sealant/validators/schema";
/**
 * The Boat host mode of the guest agent (`packages/workspaces/microvm-image/agent.mjs` with
 * `SEALANT_AGENT_HOST=boat`, its Boat-only logic in `microvm-image/boat-host.mjs`). On Boat the
 * VM is the workspace: the agent runs as a root systemd service on port 8080, sealantd runs as
 * PID 1 of its own PID namespace, and the routes the Lambda runtime shares (`/sealant/launch`,
 * `/sealant/health`, `/sealant/control`, `/sealant/recover`) keep their shapes from
 * `../microvm/agent-contract.ts`. This file states what Boat adds:
 *
 *   - the bind exchange (`boat-bind.mjs`, run by sealant over Boat exec), the same
 *     `sealant-bootstrap-v1` wire the Python guest answered: sealant keeps parsing it unchanged;
 *   - the typed recovery outcomes a durable launch record makes possible;
 *   - `POST|GET /sealant/network`: bring up the workspace's WireGuard interface to the gateway,
 *     carried over `GET /sealant/tunnel` (a WebSocket sealant opens; the VM dials nothing).
 */
import { Schema } from "effect";

/** `SEALANT_AGENT_HOST` values the agent understands. */
export const AGENT_HOSTS = ["lambda", "boat"] as const;
export type AgentHost = (typeof AGENT_HOSTS)[number];

export const BOAT_AGENT_NETWORK_ROUTE = "/sealant/network";
/**
 * The resource tunnel's WebSocket carrier, the tunnel's only transport: sealant opens it through
 * Boat's hosted HTTPS with the control token, and each binary frame is one WireGuard datagram,
 * either way. The gateway's host needs no inbound port. An agent that does not list `websocket` in
 * `carriers` (an image older than the carrier) cannot be given a tunnel.
 */
export const BOAT_AGENT_TUNNEL_ROUTE = "/sealant/tunnel";

/** Where the agent keeps what must survive an agent restart on the same boot. */
export const BOAT_AGENT_DATA_DIR = "/var/lib/sealant/agent";
/** The image's manifest digest the bind request must name (`digest` field). */
export const BOAT_AGENT_MANIFEST_FILE = "/var/lib/sealant/agent/manifest.json";

/**
 * The files the Boat image copies in from `packages/workspaces/microvm-image/`, for the image
 * recipe: the agent and its Docker service, the Boat host module and the bind CLI (which carries
 * its own RSA-OAEP exchange). The agent starts from exactly these.
 */
export const BOAT_AGENT_FILES = [
  "microvm-image/agent.mjs",
  "microvm-image/docker-service.mjs",
  "microvm-image/boat-host.mjs",
  "microvm-image/boat-bind.mjs",
] as const;

/** The identity names Boat's receiver accepted; the bind CLI accepts exactly these. */
const name = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/));
const uuid = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/));
const sha256Hex = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
/** The one failure text the agent lets out: a reason code. */
export const boatAgentReasonSchema = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/),
);

export const boatAgentIdentitySchema = StrictStruct({
  deployment_id: name,
  instance_id: name,
  disk_lineage: name,
});

/**
 * What sealant sends the bind CLI (`node boat-bind.mjs '<json>'`), unchanged from the Python guest.
 */
export const boatAgentBindRequestSchema = StrictStruct({
  format: Schema.Literal("sealant-bootstrap-v1"),
  identity: boatAgentIdentitySchema,
  boot_id: uuid,
  manifest_digest: sha256Hex,
  operation_id: name,
  public_key: Schema.String.check(Schema.isMaxLength(4096)),
});
export type BoatAgentBindRequest = typeof boatAgentBindRequestSchema.Type;

/** The bind CLI's stdout on success; `ciphertext` is the bearer under RSA-OAEP (label as before). */
export const boatAgentBindReplySchema = StrictStruct({
  format: Schema.Literal("sealant-bootstrap-reply-v1"),
  identity: boatAgentIdentitySchema,
  boot_id: uuid,
  operation_id: name,
  ciphertext: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/]{512}$/)),
  admission: Schema.Literal("held"),
  boot: StrictStruct({ status: Schema.Literal("compatible") }),
});
export type BoatAgentBindReply = typeof boatAgentBindReplySchema.Type;

/** Why the bind CLI exited non-zero (its stderr holds exactly one of these). */
export const BOAT_AGENT_BIND_REFUSALS = [
  "bind-invalid-request",
  "bind-stale-boot",
  "bind-manifest-mismatch",
  "bind-invalid-public-key",
  "bind-identity-conflict",
  "bind-exchange-conflict",
  "bind-state-unknown",
] as const;

/** The public bind record (`<data dir>/bind.json`); the bearer itself lives on tmpfs only. */
export const boatAgentBindRecordSchema = StrictStruct({
  format: Schema.Literal("sealant-agent-bind-v1"),
  boot_id: uuid,
  identity: boatAgentIdentitySchema,
  operation_id: name,
  public_key_sha256: sha256Hex,
  /** The bearer's digest, so a recovery after a reboot is refused as `recover-new-boot`. */
  bearer_sha256: sha256Hex,
});

/** The durable launch record (`<data dir>/launch.json`), written before sealantd starts. */
export const boatAgentLaunchRecordSchema = StrictStruct({
  format: Schema.Literal("sealant-agent-launch-v1"),
  boot_id: uuid,
  run_id: TrimmedNonEmpty,
  accepted_at: IsoDateTime,
});

/**
 * Where the agent keeps what a recovery boot starts from: tmpfs (`/run/sealant`), 0600, so an
 * agent restarted on the same boot adopts the launch and a reboot never can (the file is gone
 * with the tmpfs, and its boot id would refuse it anyway).
 */
export const BOAT_AGENT_LAUNCH_ENV_FILE = "/run/sealant/agent/launch-env.json";

/**
 * The launch environment (`BOAT_AGENT_LAUNCH_ENV_FILE`), written just before the launch record.
 * `boot_env` is the env sealantd got (the secret env file's path included; that file is on tmpfs
 * too). With it a restarted agent adopts the launch:
 *
 *   - `GET /sealant/health` keeps its shape: `booted: true`; `daemonExit` absent while a
 *     `sealant-workspace-*` scope is active (the daemon an earlier agent process started runs
 *     on, outside the agent's cgroup), `{code: null, signal: null}` once none is (it exited; its
 *     code is unknown to this process); `controlSocket` as measured. On a Docker image
 *     `services.docker` is `starting` (no service is held) until a recovery boot, which needs
 *     none.
 *   - `POST /sealant/recover`: `running` while a scope is live; otherwise Docker's cgroups are
 *     swept and proved empty, every scope killed and proved gone, and `sealantd boot --recovery`
 *     starts from `boot_env` as an in-process recovery would (`restarted`, or `nothing-to-save`
 *     on exit 76).
 *
 * A launch record of this boot without this file adopts nothing: the launch stays accepted and a
 * recovery is `recover-state-unknown`.
 */
export const boatAgentLaunchEnvRecordSchema = StrictStruct({
  format: Schema.Literal("sealant-agent-launch-env-v1"),
  boot_id: uuid,
  run_id: TrimmedNonEmpty,
  contract_version: Schema.Union([Schema.Literal(1), Schema.Literal(2)]),
  capture_sourced: Schema.Boolean,
  flush_timeout_ms: Schema.Int.check(Schema.isGreaterThan(0)),
  boot_env: Schema.Record(Schema.String, Schema.String),
});

/** A refusal: `409 {reason}`. */
export const boatAgentRefusalSchema = StrictStruct({ reason: boatAgentReasonSchema });

/**
 * `503 {reason}` from a recovery that could not prove the workspace's processes gone: nothing is
 * started; sealant retries the same operation. `daemon-stop-unverified`: a
 * `sealant-workspace-*` scope is still active and its cgroup not proved empty;
 * `docker-stop-unverified`: Docker's engine cgroup or its containers' slice is not proved empty.
 */
export const BOAT_AGENT_CLOSE_UNVERIFIED = [
  "daemon-stop-unverified",
  "docker-stop-unverified",
] as const;

export const BOAT_AGENT_RECOVER_REFUSALS = [
  "recover-new-boot",
  "recover-binding-conflict",
  "recover-state-unknown",
] as const;

/**
 * `POST /sealant/recover` on Boat. `nothing-to-save` names its basis: `no-launch` (this boot was
 * bound and never launched) or `daemon` (the recovery boot exited 76).
 */
export const boatAgentRecoverResponseSchema = Schema.Union([
  StrictStruct({ outcome: Schema.Literal("running") }),
  StrictStruct({ outcome: Schema.Literal("restarted") }),
  StrictStruct({
    outcome: Schema.Literal("nothing-to-save"),
    basis: Schema.Literals(["no-launch", "daemon"]),
    detail: Schema.optional(Schema.String),
  }),
]);
export type BoatAgentRecoverResponse = typeof boatAgentRecoverResponseSchema.Type;

const wireguardKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/]{43}=$/));

/**
 * `POST /sealant/network`: the tunnel's keys and the resource subnet, with the tunnel carried over
 * `/sealant/tunnel` (`carrier: "websocket"`). The agent takes no gateway address to dial.
 */
export const boatAgentNetworkRequestSchema = StrictStruct({
  format: Schema.Literal("sealant-guest-network-v1"),
  binding: Schema.Unknown,
  private_key: wireguardKey,
  public_key: wireguardKey,
  gateway_key: wireguardKey,
  carrier: Schema.Literal("websocket"),
  subnet: Schema.String.check(Schema.isPattern(/^\d{1,3}(\.\d{1,3}){3}\/27$/)),
});
export type BoatAgentNetworkRequest = typeof boatAgentNetworkRequestSchema.Type;

export const BOAT_AGENT_NETWORK_REFUSALS = [
  "invalid-network-config",
  "invalid-network-key",
  "invalid-network-destination",
  "network-binding-conflict",
  "network-setup-unresolved",
  // A setup that failed, by the step it failed in (500), or for any other reason.
  "network-link-failed",
  "network-wg-failed",
  "network-address-failed",
  "network-route-failed",
  "network-resolver-failed",
  "network-setup-failed",
] as const;

/** Mirrors the Python `guest_network.configure` reply. */
export const boatAgentNetworkResponseSchema = StrictStruct({
  format: Schema.Literal("sealant-guest-network-status-v1"),
  binding: Schema.Unknown,
  receipt: sha256Hex,
  configured: Schema.Literal(true),
  handshake: Schema.Literal("unverified"),
});
export type BoatAgentNetworkResponse = typeof boatAgentNetworkResponseSchema.Type;

/** `GET /sealant/network`: what the agent measured just now. */
export const boatAgentNetworkStatusSchema = StrictStruct({
  configured: Schema.Boolean,
  handshake: Schema.Literals(["verified", "unverified"]),
  dns: Schema.Literals(["udp-and-tcp", "unavailable"]),
  /**
   * Sent by agents built before the in-VM Docker network policy was removed, on sessions started
   * before the upgrade. Accepted so their status still parses; never read, never waited for.
   */
  docker_policy: Schema.optional(Schema.Literals(["absent", "pending", "applied", "failed"])),
  /**
   * What the tunnel sent the gateway and received from it, in bytes (`wg show transfer`), while it
   * is configured: initiations sent and nothing received is a gateway endpoint that never answers.
   * Absent when wg could not say, and from agents older than this field.
   */
  transfer: Schema.optional(
    StrictStruct({
      sent: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      received: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
  /**
   * How this agent can carry the tunnel. Today's agents list `websocket` alone; older ones also
   * list `udp` (a gateway address the VM dialled, no longer offered), and the oldest list nothing.
   */
  carriers: Schema.optional(Schema.Array(Schema.Literals(["udp", "websocket"]))),
  /** Whether sealant's end of `/sealant/tunnel` is attached now. */
  carrier_attached: Schema.optional(Schema.Boolean),
});
export type BoatAgentNetworkStatus = typeof boatAgentNetworkStatusSchema.Type;

/** The interface the agent owns in the VM's own namespace; Boat's `wg0` is never touched. */
export const BOAT_AGENT_WIREGUARD_INTERFACE = "sealant-wg";
export const BOAT_AGENT_GATEWAY_ADDRESS = "100.127.255.253";
export const BOAT_AGENT_CLIENT_ADDRESS = "100.127.255.254";
