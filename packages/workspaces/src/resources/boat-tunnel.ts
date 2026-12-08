import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { ResourceInstanceRecord, ResourceWorkspaceLink } from "@sealant/db";
import { boatExecutionTargetSchema, type BoatExecutionTarget } from "@sealant/validators";
import { Ipv4, StrictStruct } from "@sealant/validators/schema";
import { Effect, Redacted, Schema } from "effect";

import {
  createDockerCommandRunner,
  type DockerCommandRunner,
} from "../runtime/docker-runtime-adapter.js";
import { reachNetworkName, RESOURCE_LABELS } from "./docker-resource-argv.js";
import type { ResourceRuntime, ResourceSubnets } from "./docker-resource-runtime.js";
import { desiredAttachments } from "./reach.js";

const OWNER = "sealant.boat-tunnel";
const CONFIG = "sealant.boat-tunnel-config";
const PROGRAM = "/usr/local/lib/sealant/gateway.py";
const key = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9+/]{43}=$/),
  Schema.makeFilter((value) => {
    const bytes = Buffer.from(value, "base64");
    return (
      (bytes.length === 32 &&
        bytes.some((byte) => byte !== 0) &&
        bytes.toString("base64") === value) ||
      "Invalid input"
    );
  }),
);
const image = Schema.String.check(Schema.isPattern(/^(?:[a-z0-9./:_-]+@)?sha256:[a-f0-9]{64}$/));
const port = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65535));
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
/** What labels a gateway and its networks as one execution's: a digest of its whole target. */
export const boatTunnelBinding = (target: BoatExecutionTarget) =>
  hash(JSON.stringify(Schema.decodeUnknownSync(boatExecutionTargetSchema)(target)));
const bindingOf = boatTunnelBinding;
const networkSchema = Schema.Struct({
  Driver: Schema.Literal("bridge"),
  Internal: Schema.Boolean,
  Labels: Schema.Record(Schema.String, Schema.String),
  IPAM: Schema.Struct({
    Config: Schema.Array(Schema.Struct({ Subnet: Schema.String, Gateway: Schema.String })).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(1),
    ),
  }),
  Containers: Schema.Record(Schema.String, Schema.Struct({ Name: Schema.String })).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
const containerSchema = Schema.Struct({
  Id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  Image: Schema.String,
  Config: Schema.Struct({
    Labels: Schema.Record(Schema.String, Schema.String),
    User: Schema.String,
    Entrypoint: Schema.Array(Schema.String),
    Cmd: Schema.Array(Schema.String),
  }),
  State: Schema.Struct({ Running: Schema.Boolean, StartedAt: Schema.String }),
  HostConfig: Schema.Struct({
    Privileged: Schema.Boolean,
    ReadonlyRootfs: Schema.Boolean,
    CapAdd: Schema.Array(Schema.String),
    CapDrop: Schema.Array(Schema.String),
    SecurityOpt: Schema.Array(Schema.String),
    Memory: Schema.Finite,
    NanoCpus: Schema.Finite,
    PidsLimit: Schema.Finite,
    RestartPolicy: Schema.Struct({ Name: Schema.String }),
    Tmpfs: Schema.Record(Schema.String, Schema.String),
    PortBindings: Schema.Record(
      Schema.String,
      Schema.Array(Schema.Struct({ HostIp: Schema.String, HostPort: Schema.String })),
    ),
    Sysctls: Schema.Record(Schema.String, Schema.String),
    Binds: Schema.NullOr(Schema.Array(Schema.String)),
    NetworkMode: Schema.String,
    PidMode: Schema.String,
    IpcMode: Schema.String,
  }),
  Mounts: Schema.Array(Schema.Struct({ Type: Schema.String, Destination: Schema.String })),
  NetworkSettings: Schema.Struct({ Networks: Schema.Record(Schema.String, Schema.Unknown) }),
});
const statusSchema = StrictStruct({
  format: Schema.Literal("sealant-resource-gateway-status-v1"),
  config: StrictStruct({
    format: Schema.Literal("sealant-resource-tunnel-v1"),
    binding: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    publicKey: key,
    peerKey: key,
    subnet: Schema.String,
    bridge: Schema.String,
  }),
  gateway: Schema.Literal("100.127.255.253"),
  client: Schema.Literal("100.127.255.254"),
  dns: Schema.Literal("udp-and-tcp"),
  peerHandshake: Schema.Literal("unverified"),
});

/** Safe failure codes never contain Docker argv, request bodies or WireGuard key material. */
export class BoatTunnelError extends Schema.TaggedError<BoatTunnelError>()("BoatTunnelError", {
  code: Schema.Literals(["invalid-input", "ownership-conflict", "gateway-unavailable"]),
}) {
  override get message(): string {
    return `Boat resource tunnel: ${this.code}`;
  }
}

/** The durable caller freezes the target, key and UDP port before invoking this adapter. */
export interface BoatTunnelInput {
  readonly target: BoatExecutionTarget;
  readonly privateKey: Redacted.Redacted;
  readonly peerKey: string;
  readonly listenPort: number;
  readonly link: ResourceWorkspaceLink | undefined;
  readonly instances: readonly ResourceInstanceRecord[];
  /**
   * When `true` (used by paired-node key rotation), an existing container that passes the exact
   * `OWNER === binding` check but carries an older keypair config digest is replaced in place
   * while preserving the run's owned egress and reach networks. Default `false` (Boat fails closed
   * with `ownership-conflict` on any config digest mismatch).
   */
  readonly replaceOnRekey?: boolean;
}

/** Endpoint acknowledgement only. This never establishes guest connectivity or daemon readiness. */
export interface BoatTunnelEndpoint {
  readonly container: string;
  readonly containerId: string;
  /** A restart invalidates the previous acknowledgement and requires a fresh peer handshake. */
  readonly gatewayEpoch: string;
  readonly binding: string;
  readonly publicKey: string;
  readonly peerKey: string;
  readonly listenPort: number;
  readonly reachSubnet: string;
  readonly gateway: "100.127.255.253";
  readonly client: "100.127.255.254";
  readonly receipt: string;
  readonly peerHandshake: "unverified";
}

/** Host endpoint lifecycle only; the caller owns durable issuance, key custody and admission. */
export interface BoatTunnel {
  readonly ensure: (input: BoatTunnelInput) => Effect.Effect<BoatTunnelEndpoint, BoatTunnelError>;
  readonly remove: (target: BoatExecutionTarget) => Effect.Effect<void, BoatTunnelError>;
}

/** One stable Docker gateway name per deployment and run, outside the workspace exit watcher. */
export const boatTunnelName = (target: BoatExecutionTarget): string => {
  const parsed = Schema.decodeUnknownSync(boatExecutionTargetSchema)(target);
  return `boat-tunnel-${hash(JSON.stringify([parsed.deploymentId, parsed.runId])).slice(0, 32)}`;
};

/** What a gateway container is made from; its label is a digest of this. */
export interface BoatTunnelGatewayIdentity {
  readonly binding: string;
  readonly publicKey: string;
  readonly peerKey: string;
  readonly listenPort: number;
  readonly gatewayImage: string;
}
/**
 * The two labels a run's gateway may carry. `relayed`: its port is published on the relay host
 * alone, as every gateway is made now. `dialled`: made before the upgrade on a deployment whose
 * VMs could dial the gateway, its port published on every interface. That one is adopted as it is
 * until its run ends, so a session started before the upgrade keeps its resources; none is made.
 */
export const boatTunnelConfigDigests = (
  identity: BoatTunnelGatewayIdentity,
  publishHost: string,
): { readonly relayed: string; readonly dialled: string } => {
  const { binding, publicKey, peerKey, listenPort, gatewayImage } = identity;
  const ordered = { binding, publicKey, peerKey, listenPort, gatewayImage };
  return {
    relayed: hash(JSON.stringify({ ...ordered, publishHost })),
    dialled: hash(JSON.stringify(ordered)),
  };
};

/**
 * `docker create` for a run's gateway. `publish` is where its WireGuard port is published: the
 * relay host's address and the run's port (`127.0.0.1:<port>`), as every gateway is made now.
 */
export const boatTunnelCreateArgs = (input: {
  readonly name: string;
  readonly binding: string;
  readonly configDigest: string;
  readonly egress: string;
  readonly publish: string;
  readonly gatewayImage: string;
}): readonly string[] => [
  "create",
  "--name",
  input.name,
  "--label",
  `${OWNER}=${input.binding}`,
  "--label",
  `${CONFIG}=${input.configDigest}`,
  "--network",
  input.egress,
  "--publish",
  `${input.publish}:51820/udp`,
  "--restart",
  "no",
  "--read-only",
  "--cap-drop",
  "ALL",
  "--cap-add",
  "NET_ADMIN",
  "--security-opt",
  "no-new-privileges:true",
  "--memory",
  "134217728",
  "--cpus",
  "0.5",
  "--pids-limit",
  "64",
  "--sysctl",
  "net.ipv4.ip_forward=1",
  "--sysctl",
  "net.ipv6.conf.all.disable_ipv6=1",
  "--tmpfs",
  "/run/sealant-tunnel:rw,nosuid,nodev,noexec,size=1m,mode=0700",
  input.gatewayImage,
];

/** Docker implementation of a single-peer encrypted endpoint in the existing resource reach network. */
export class DockerBoatTunnel implements BoatTunnel {
  private readonly docker: DockerCommandRunner;
  /** The image must be a locally available immutable digest, never a mutable tag. */
  constructor(
    private readonly options: {
      readonly gatewayImage: string;
      readonly subnets: ResourceSubnets;
      readonly resources: Pick<ResourceRuntime, "attachExecutor" | "detachExecutor">;
      readonly dockerSocketPath?: string;
      /**
       * The one host address the gateway's WireGuard port is published on: where the worker
       * relays the carried tunnel. The port is never on a public interface.
       */
      readonly publishHost: string;
      /** Optional command runner override for unit tests; production uses `createDockerCommandRunner`. */
      readonly runner?: DockerCommandRunner;
    },
  ) {
    this.docker =
      options.runner ??
      createDockerCommandRunner(options.dockerSocketPath ?? "/var/run/docker.sock");
  }
  private run(args: readonly string[], input?: string, timeoutMs = 15_000) {
    return this.docker("docker", [...args], {
      timeoutMs,
      ...(input === undefined ? {} : { input }),
    });
  }
  private async exists(kind: "container" | "network", name: string): Promise<boolean> {
    // List first: an unavailable daemon must never be mistaken for absence after an inspect error.
    const result = await this.run(
      kind === "container"
        ? ["ps", "-a", "--format", "{{.Names}}"]
        : ["network", "ls", "--format", "{{.Name}}"],
    );
    return result.stdout.split("\n").includes(name);
  }
  private async network(name: string) {
    return Schema.decodeUnknownSync(networkSchema)(
      JSON.parse((await this.run(["network", "inspect", "--format", "{{json .}}", name])).stdout),
    );
  }
  private async ownedContainer(name: string, binding: string) {
    if (!(await this.exists("container", name))) return undefined;
    const raw: unknown = JSON.parse(
      (await this.run(["inspect", "--format", "{{json .}}", name])).stdout,
    );
    const identity = Schema.decodeUnknownSync(
      Schema.Struct({
        Config: Schema.Struct({
          Labels: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
        }),
      }),
    )(raw);
    if (identity.Config.Labels?.[OWNER] !== binding)
      throw new BoatTunnelError({ code: "ownership-conflict" });
    return Schema.decodeUnknownSync(containerSchema)(raw);
  }
  private async ensureNetwork(
    name: string,
    kind: "reach" | "egress",
    owner: string,
    binding: string,
  ): Promise<void> {
    const subnet = await this.options.subnets.allocate({ name, kind, owner });
    const [address, prefix] = Schema.decodeUnknownSync(
      Schema.Tuple([Ipv4, Schema.Literal(kind === "reach" ? "27" : "28")]),
    )(subnet.split("/"));
    const octets = address.split(".");
    const lastOctet = Number(octets.pop());
    if (lastOctet % 2 ** (32 - Number(prefix)) !== 0)
      throw new BoatTunnelError({ code: "invalid-input" });
    // Docker 28 omits an automatically chosen gateway from network inspection.
    const gateway = [...octets, lastOctet + 1].join(".");
    if (!(await this.exists("network", name))) {
      try {
        await this.run([
          "network",
          "create",
          "--driver",
          "bridge",
          ...(kind === "reach" ? ["--internal"] : []),
          "--subnet",
          subnet,
          "--gateway",
          gateway,
          "--label",
          `${OWNER}=${binding}`,
          "--label",
          `${RESOURCE_LABELS.network}=${kind}`,
          name,
        ]);
      } catch {
        // A racing exact creator may have won. Only positive owned inspection permits adoption.
      }
    }
    const value = await this.network(name);
    if (
      value.Internal !== (kind === "reach") ||
      value.Labels[OWNER] !== binding ||
      value.IPAM.Config[0]?.Subnet !== subnet ||
      value.IPAM.Config[0]?.Gateway !== gateway
    )
      throw new BoatTunnelError({ code: "ownership-conflict" });
  }
  /** Replays use the same container, peer and port. Unknown results leave owned obligations in place. */
  ensure(input: BoatTunnelInput): Effect.Effect<BoatTunnelEndpoint, BoatTunnelError> {
    return Effect.tryPromise({
      try: async (): Promise<BoatTunnelEndpoint> => {
        let target: BoatExecutionTarget;
        let privateKey: string;
        let publicKey: string;
        let peerKey: string;
        let listenPort: number;
        let gatewayImage: string;
        try {
          target = Schema.decodeUnknownSync(boatExecutionTargetSchema)(input.target);
          if (input.link !== undefined && target.workspaceId !== input.link.workspaceId)
            throw new Error();
          privateKey = Schema.decodeUnknownSync(key)(Redacted.value(input.privateKey));
          peerKey = Schema.decodeUnknownSync(key)(input.peerKey);
          listenPort = Schema.decodeUnknownSync(port)(input.listenPort);
          gatewayImage = Schema.decodeUnknownSync(image)(this.options.gatewayImage);
          const privateObject = createPrivateKey({
            key: Buffer.concat([
              Buffer.from("302e020100300506032b656e04220420", "hex"),
              Buffer.from(privateKey, "base64"),
            ]),
            format: "der",
            type: "pkcs8",
          });
          publicKey = createPublicKey(privateObject)
            .export({ format: "der", type: "spki" })
            .subarray(-32)
            .toString("base64");
          if (peerKey === publicKey) throw new Error();
        } catch {
          throw new BoatTunnelError({ code: "invalid-input" });
        }
        const name = boatTunnelName(target);
        const binding = bindingOf(target);
        const publishHost = this.options.publishHost;
        const { relayed: configDigest, dialled: dialledDigest } = boatTunnelConfigDigests(
          { binding, publicKey, peerKey, listenPort, gatewayImage },
          publishHost,
        );
        const egress = `${name}-egress`;
        const inspectImageId = async (): Promise<string> =>
          (await this.run(["image", "inspect", "--format", "{{.Id}}", gatewayImage])).stdout.trim();
        let rawImageId: string;
        try {
          rawImageId = await inspectImageId();
        } catch (inspectError) {
          // Only pull immutable digest-pinned registry references (never bare local sha256 IDs).
          if (!gatewayImage.includes("@sha256:")) throw inspectError;
          await this.run(["pull", "--quiet", gatewayImage], undefined, 60_000);
          rawImageId = await inspectImageId();
        }
        const imageId = Schema.decodeUnknownSync(
          Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
        )(rawImageId);
        await this.ensureNetwork(egress, "egress", name, binding);
        await this.ensureNetwork(reachNetworkName(name), "reach", name, binding);
        const owned = async (allowReplace = false) => {
          const found = await this.ownedContainer(name, binding);
          const label = found?.Config.Labels[CONFIG];
          if (found !== undefined && label !== configDigest && label !== dialledDigest) {
            if (allowReplace && input.replaceOnRekey === true) {
              // Strictly ownership-checked (`this.ownedContainer` already verified `OWNER === binding`):
              // remove only this exact owned container so a fresh container with the rotated
              // WireGuard keys can boot on the existing owned egress + reach networks.
              await this.run(["rm", "-f", found.Id]);
              return undefined;
            }
            throw new BoatTunnelError({ code: "ownership-conflict" });
          }
          return found;
        };
        let container = await owned(true);
        if (container === undefined) {
          try {
            await this.run(
              boatTunnelCreateArgs({
                name,
                binding,
                configDigest,
                egress,
                publish: `${publishHost}:${String(listenPort)}`,
                gatewayImage,
              }),
            );
          } catch {
            // Never remove or replace on an ambiguous create response.
          }
          container = await owned();
        }
        if (container === undefined) throw new BoatTunnelError({ code: "gateway-unavailable" });
        const dialled = container.Config.Labels[CONFIG] === dialledDigest;
        const publishedOn = dialled ? "" : publishHost;
        if (container.Image !== imageId) throw new BoatTunnelError({ code: "ownership-conflict" });
        const host = container.HostConfig;
        if (
          host.Privileged ||
          !host.ReadonlyRootfs ||
          !isDeepStrictEqual(
            host.CapAdd.map((value) => value.replace(/^CAP_/, "")),
            ["NET_ADMIN"],
          ) ||
          !isDeepStrictEqual(host.CapDrop, ["ALL"]) ||
          !isDeepStrictEqual(host.SecurityOpt, ["no-new-privileges:true"]) ||
          host.Memory !== 134217728 ||
          host.NanoCpus !== 500000000 ||
          host.PidsLimit !== 64 ||
          host.RestartPolicy.Name !== "no" ||
          host.NetworkMode !== egress ||
          host.PidMode !== "" ||
          host.IpcMode !== "private" ||
          (host.Binds !== null && host.Binds.length !== 0) ||
          container.Mounts.some(
            (mount) => mount.Type !== "tmpfs" || mount.Destination !== "/run/sealant-tunnel",
          ) ||
          !isDeepStrictEqual(host.Tmpfs, {
            "/run/sealant-tunnel": "rw,nosuid,nodev,noexec,size=1m,mode=0700",
          }) ||
          !isDeepStrictEqual(host.Sysctls, {
            "net.ipv4.ip_forward": "1",
            "net.ipv6.conf.all.disable_ipv6": "1",
          }) ||
          !isDeepStrictEqual(host.PortBindings, {
            "51820/udp": [{ HostIp: publishedOn, HostPort: String(listenPort) }],
          }) ||
          container.Config.User !== "root" ||
          !isDeepStrictEqual(container.Config.Entrypoint, ["python3", "-I", "-B", PROGRAM]) ||
          !isDeepStrictEqual(container.Config.Cmd, ["serve"]) ||
          Object.keys(container.NetworkSettings.Networks).some(
            (network) => network !== egress && network !== reachNetworkName(name),
          )
        )
          throw new BoatTunnelError({ code: "ownership-conflict" });
        if (!container.State.Running) await this.run(["start", name]);
        const attachments =
          input.link === undefined
            ? []
            : desiredAttachments([{ ...input.link, executor: name }], input.instances);
        await this.options.resources.attachExecutor(name, attachments);
        const attached = await owned();
        if (
          attached === undefined ||
          !isDeepStrictEqual(
            Object.keys(attached.NetworkSettings.Networks).toSorted(),
            [egress, reachNetworkName(name)].toSorted(),
          )
        )
          throw new BoatTunnelError({ code: "ownership-conflict" });
        const reach = await this.network(reachNetworkName(name));
        const subnet = reach.IPAM.Config[0];
        const wanted = new Set([name, ...attachments.map((entry) => entry.container)]);
        if (
          !reach.Internal ||
          reach.Labels[OWNER] !== binding ||
          reach.Labels[RESOURCE_LABELS.network] !== "reach" ||
          subnet === undefined ||
          Object.values(reach.Containers).some((entry) => !wanted.delete(entry.Name)) ||
          wanted.size !== 0
        )
          throw new BoatTunnelError({ code: "ownership-conflict" });
        const egressObserved = await this.network(egress);
        if (Object.values(egressObserved.Containers).some((entry) => entry.Name !== name))
          throw new BoatTunnelError({ code: "ownership-conflict" });
        const config = {
          format: "sealant-resource-tunnel-v1",
          binding,
          publicKey,
          peerKey,
          subnet: subnet.Subnet,
          bridge: subnet.Gateway,
        };
        await this.run(
          ["exec", "-i", name, "python3", "-I", "-B", PROGRAM, "configure"],
          JSON.stringify({ ...config, privateKey }),
        );
        let observed: typeof statusSchema.Type | undefined;
        // Container start is not service readiness. Status proves the exact configuration,
        // policy and both DNS transports; bounded polling tolerates a late dnsmasq startup.
        const readyBy = Date.now() + 30_000;
        while (Date.now() < readyBy) {
          try {
            observed = Schema.decodeUnknownSync(statusSchema)(
              JSON.parse(
                (
                  await this.run(
                    ["exec", name, "python3", "-I", "-B", PROGRAM, "status"],
                    undefined,
                    Math.max(1, Math.min(5000, readyBy - Date.now())),
                  )
                ).stdout,
              ),
            );
            break;
          } catch {
            await new Promise<void>((resolve) =>
              setTimeout(resolve, Math.min(200, Math.max(0, readyBy - Date.now()))),
            );
          }
        }
        if (observed === undefined) throw new BoatTunnelError({ code: "gateway-unavailable" });
        if (!isDeepStrictEqual(observed.config, config))
          throw new BoatTunnelError({ code: "ownership-conflict" });
        const receipt = hash(
          JSON.stringify({
            configDigest: dialled ? dialledDigest : configDigest,
            containerId: container.Id,
            gatewayEpoch: attached.State.StartedAt,
            subnet: subnet.Subnet,
            gateway: observed.gateway,
            client: observed.client,
            attachments: attachments
              .map((entry) => [entry.instanceId, entry.alias])
              .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
          }),
        );
        return {
          container: name,
          containerId: container.Id,
          gatewayEpoch: attached.State.StartedAt,
          binding,
          publicKey,
          peerKey,
          listenPort,
          reachSubnet: subnet.Subnet,
          gateway: observed.gateway,
          client: observed.client,
          receipt,
          peerHandshake: "unverified",
        };
      },
      catch: (error) =>
        error instanceof BoatTunnelError
          ? error
          : new BoatTunnelError({ code: "gateway-unavailable" }),
    });
  }
  /** Removes only the exact target's gateway and networks. Resources and their volumes remain. */
  remove(target: BoatExecutionTarget): Effect.Effect<void, BoatTunnelError> {
    return Effect.tryPromise({
      try: async () => {
        const name = boatTunnelName(target);
        const binding = bindingOf(target);
        const held = await this.ownedContainer(name, binding);
        const reach = reachNetworkName(name);
        if (await this.exists("network", reach)) {
          const value = await this.network(reach);
          if (
            !value.Internal ||
            value.Labels[OWNER] !== binding ||
            Object.values(value.Containers).some(
              (entry) => entry.Name !== name && !entry.Name.startsWith("sealres-"),
            )
          )
            throw new BoatTunnelError({ code: "ownership-conflict" });
        }
        if (held !== undefined) await this.run(["rm", "-f", held.Id]);
        await this.options.resources.detachExecutor(name);
        const egress = `${name}-egress`;
        if (await this.exists("network", egress)) {
          const value = await this.network(egress);
          if (value.Labels[OWNER] !== binding || Object.keys(value.Containers).length !== 0)
            throw new BoatTunnelError({ code: "ownership-conflict" });
          await this.run(["network", "rm", egress]);
        }
        await this.options.subnets.release(egress);
        if (
          (await this.ownedContainer(name, binding)) !== undefined ||
          (await this.exists("network", reach)) ||
          (await this.exists("network", egress))
        )
          throw new BoatTunnelError({ code: "ownership-conflict" });
      },
      catch: (error) =>
        error instanceof BoatTunnelError
          ? error
          : new BoatTunnelError({ code: "gateway-unavailable" }),
    });
  }
}
