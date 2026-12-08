/**
 * Adversarial regression tests for paired-node WireGuard-over-WSS resource tunnels:
 * - Real `DockerBoatTunnel` live key rotation (`replaceOnRekey: true` vs Boat default conflict)
 * - Mend worktree resource instance keys (`definitionId@worktreeId`) alias derivation
 * - Post-unlink gateway removal using persisted immutable `workspaceId`
 * - Durable `preparing` crash recovery, `tornDown: false` retention, failed gateway removal retry,
 *   and revoked-while-worker-down gateway cleanup
 * - Hub RPC `code` + `message` sanitization before span completion
 * - Offline `stop` durable teardown and `recover` `runIdResolver` + error propagation
 * - Fail-closed `makeUnavailableGatewayController` and live `refreshWorkspaceLinks`
 */
import dgram from "node:dgram";
import { EventEmitter } from "node:events";

import { describe, expect, it } from "@effect/vitest";
import {
  ResourceInstanceAlias,
  ResourceInstanceKey,
  ResourceWorktreeKey,
} from "@sealant/api-contracts";
import { CredentialCipherLayer } from "@sealant/credentials";
import {
  ComputeNodeRepoUnexpectedError,
  ComputeNodesRepo,
  ComputeNodesRepoMemory,
  ComputeNodeTunnelsRepo,
  ComputeNodeTunnelsRepoMemory,
  ControlPlaneEventBusLayer,
  type ResourceInstanceRecord,
  type ResourceInstanceRepoService,
  type ResourceLinkRepoService,
  type ResourceWorkspaceLink,
} from "@sealant/db";
import {
  ConfigProvider,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Result,
  Schedule,
  Schema,
} from "effect";
import { afterEach } from "vitest";

import {
  decodeJsonPayload,
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  NodePairingService,
  NodePairingServiceLayer,
  NodeRpcError,
  NodeWssHub,
  NodeWssHubLayer,
  type NodeFrame,
  type NodeSocket,
} from "../../nodes/index.js";
import { DockerBoatTunnel } from "../../resources/boat-tunnel.js";
import { reachNetworkName } from "../../resources/docker-resource-argv.js";
import type { ResourceRuntime, ResourceSubnets } from "../../resources/docker-resource-runtime.js";
import type { ReachAttachment } from "../../resources/reach.js";
import { instanceRecord, postgresSpec } from "../../resources/resource.fixture.js";
import type { DockerCommandRunner } from "../docker-runtime-adapter.js";
import * as PairedNodeRuntimeAdapterLayer from "../paired-node/layer.js";
import { formatPairedNodeResourceId } from "../paired-node/service.js";
import * as ResourceTunnelCarrierLayer from "./carrier/layer.js";
import { generateWireGuardKeyPair } from "./crypto.js";
import {
  makeDockerPairedNodeGatewayController,
  makePassthroughGatewayController,
  makeUnavailableGatewayController,
  pairedNodeBoatTarget,
} from "./paired-node/docker-gateway.js";
import * as PairedNodeResourceTunnelManagerLayer from "./paired-node/layer.js";
import {
  makePairedNodeResourceTunnelLifecycle,
  makeUnavailableResourceTunnelLifecycle,
} from "./paired-node/lifecycle.js";
import {
  PairedNodeGatewayController,
  PairedNodeResourceTunnelError,
  PairedNodeResourceTunnelManager,
  type PairedNodeGatewayControllerService,
} from "./paired-node/service.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn();
});

const openUdpGateway = async () => {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => socket.close(() => resolve())));
  return { socket, port: socket.address().port };
};

class FakeNodeSocket extends EventEmitter implements NodeSocket {
  readyState = 1;
  bufferedAmount = 0;
  onFrame: ((frame: NodeFrame) => void) | undefined;

  send(data: Uint8Array | string, cb?: (err?: Error) => void) {
    if (this.readyState !== 1) {
      cb?.(new Error("socket closed"));
      return;
    }
    const raw = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    cb?.();
    const decoded = decodeNodeFrame(raw);
    if (decoded.ok) {
      queueMicrotask(() => {
        this.onFrame?.(decoded.frame);
      });
    }
  }

  ping() {}

  terminate() {
    this.close(1006, "terminated");
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason, "utf8"));
  }

  emitFrame(bytes: Uint8Array) {
    if (this.readyState !== 1) return;
    this.emit("message", Buffer.from(bytes), true);
  }
}

const fastCarrierConfig = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    SEALANT_BOAT_TUNNEL_RECONNECT_MIN_MS: 20,
    SEALANT_BOAT_TUNNEL_RECONNECT_MAX_MS: 40,
    SEALANT_BOAT_TUNNEL_GONE_ATTEMPTS: 3,
    SEALANT_BOAT_TUNNEL_REPLACED_HOLD_OFF_MS: 300_000,
    SEALANT_BOAT_TUNNEL_PING_INTERVAL_MS: 20_000,
  }),
);

const GATEWAY_IMAGE_ID = `sha256:${"a".repeat(64)}`;
const GATEWAY_IMAGE_REF = `ghcr.io/sealant-sh/boat-gateway@${GATEWAY_IMAGE_ID}`;

interface FakeContainer {
  readonly id: string;
  readonly name: string;
  readonly labels: Record<string, string>;
  readonly egress: string;
  readonly hostIp: string;
  readonly hostPort: string;
  readonly networks: Set<string>;
  running: boolean;
  configured:
    | {
        readonly format: "sealant-resource-tunnel-v1";
        readonly binding: string;
        readonly publicKey: string;
        readonly peerKey: string;
        readonly subnet: string;
        readonly bridge: string;
      }
    | undefined;
}

interface FakeNetwork {
  readonly name: string;
  readonly internal: boolean;
  readonly labels: Record<string, string>;
  readonly subnet: string;
  readonly gateway: string;
  readonly containers: Map<string, string>;
}

const parseLabels = (args: readonly string[]): Record<string, string> => {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--label" && i + 1 < args.length) {
      const pair = args[i + 1]!;
      const eq = pair.indexOf("=");
      if (eq > 0) {
        out[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
    }
  }
  return out;
};

const flagValue = (args: readonly string[], flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
};

const gatewayConfigurePayloadSchema = Schema.Struct({
  format: Schema.Literal("sealant-resource-tunnel-v1"),
  binding: Schema.String,
  publicKey: Schema.String,
  peerKey: Schema.String,
  subnet: Schema.String,
  bridge: Schema.String,
});
const decodeGatewayConfigurePayload = Schema.decodeUnknownSync(gatewayConfigurePayloadSchema);

const testRpcRequestSchema = Schema.Struct({
  method: Schema.String,
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const decodeTestRpcRequest = Schema.decodeUnknownOption(testRpcRequestSchema);

const makeWorktreeInstance = (
  uuid: string,
  key: string,
  alias: string,
  worktreeKey: string,
): ResourceInstanceRecord =>
  instanceRecord({
    uuid,
    resourceDomainId: "rdm_mend_1",
    key: ResourceInstanceKey.make(key),
    spec: postgresSpec({
      alias: ResourceInstanceAlias.make(alias),
      worktreeKey: ResourceWorktreeKey.make(worktreeKey),
    }),
    desired: "running",
    observed: { kind: "running", since: new Date().toISOString() },
  });

const makeFakeDockerHarness = () => {
  const containers = new Map<string, FakeContainer>();
  const networks = new Map<string, FakeNetwork>();
  const commands: Array<readonly string[]> = [];
  let nextContainerSeq = 1;

  const attachToReach = (executor: string, attachments: ReadonlyArray<ReachAttachment>) => {
    const reachName = reachNetworkName(executor);
    const reach = networks.get(reachName);
    const ctr = containers.get(executor);
    if (reach !== undefined && ctr !== undefined) {
      reach.containers.clear();
      reach.containers.set(ctr.id, ctr.name);
      ctr.networks.add(reachName);
      for (const att of attachments) {
        reach.containers.set(`res_${att.instanceId}`, att.container);
      }
    }
  };

  const detachFromReach = (executor: string) => {
    const reachName = reachNetworkName(executor);
    networks.delete(reachName);
    containers.get(executor)?.networks.delete(reachName);
  };

  const runner: DockerCommandRunner = async (_command, args, options) => {
    commands.push([...args]);
    const cmd = args[0];

    if (cmd === "ps") {
      return {
        stdout: [...containers.keys()].join("\n"),
        stderr: "",
      };
    }

    if (cmd === "image" && args[1] === "inspect") {
      return { stdout: `${GATEWAY_IMAGE_ID}\n`, stderr: "" };
    }

    if (cmd === "network") {
      const sub = args[1];
      if (sub === "ls") {
        return {
          stdout: [...networks.keys()].join("\n"),
          stderr: "",
        };
      }
      if (sub === "inspect") {
        const name = args[args.length - 1]!;
        const net = networks.get(name);
        if (net === undefined) {
          throw new Error(`No such network: ${name}`);
        }
        const containersObj: Record<string, { readonly Name: string }> = {};
        for (const [cid, cname] of net.containers.entries()) {
          containersObj[cid] = { Name: cname };
        }
        return {
          stdout: JSON.stringify({
            Driver: "bridge",
            Internal: net.internal,
            Labels: net.labels,
            IPAM: { Config: [{ Subnet: net.subnet, Gateway: net.gateway }] },
            Containers: containersObj,
          }),
          stderr: "",
        };
      }
      if (sub === "create") {
        const name = args[args.length - 1]!;
        const subnet = flagValue(args, "--subnet") ?? "172.26.10.0/27";
        const gateway = flagValue(args, "--gateway") ?? "172.26.10.1";
        networks.set(name, {
          name,
          internal: args.includes("--internal"),
          labels: parseLabels(args),
          subnet,
          gateway,
          containers: new Map(),
        });
        return { stdout: name, stderr: "" };
      }
      if (sub === "rm") {
        const name = args[args.length - 1]!;
        networks.delete(name);
        return { stdout: name, stderr: "" };
      }
    }

    if (cmd === "inspect") {
      const ref = args[args.length - 1]!;
      const found = containers.get(ref) ?? [...containers.values()].find((item) => item.id === ref);
      if (found === undefined) {
        throw new Error(`No such object: ${ref}`);
      }
      const netObj: Record<string, Record<string, never>> = {};
      for (const n of found.networks) netObj[n] = {};
      return {
        stdout: JSON.stringify({
          Id: found.id,
          Image: GATEWAY_IMAGE_ID,
          Config: {
            Labels: found.labels,
            User: "root",
            Entrypoint: ["python3", "-I", "-B", "/usr/local/lib/sealant/gateway.py"],
            Cmd: ["serve"],
          },
          State: { Running: found.running, StartedAt: "2026-12-07T15:00:00.000000000Z" },
          HostConfig: {
            Privileged: false,
            ReadonlyRootfs: true,
            CapAdd: ["NET_ADMIN"],
            CapDrop: ["ALL"],
            SecurityOpt: ["no-new-privileges:true"],
            Memory: 134217728,
            NanoCpus: 500000000,
            PidsLimit: 64,
            RestartPolicy: { Name: "no" },
            Tmpfs: {
              "/run/sealant-tunnel": "rw,nosuid,nodev,noexec,size=1m,mode=0700",
            },
            PortBindings: {
              "51820/udp": [{ HostIp: found.hostIp, HostPort: found.hostPort }],
            },
            Sysctls: {
              "net.ipv4.ip_forward": "1",
              "net.ipv6.conf.all.disable_ipv6": "1",
            },
            Binds: [],
            NetworkMode: found.egress,
            PidMode: "",
            IpcMode: "private",
          },
          Mounts: [{ Type: "tmpfs", Destination: "/run/sealant-tunnel" }],
          NetworkSettings: { Networks: netObj },
        }),
        stderr: "",
      };
    }

    if (cmd === "create") {
      const name = flagValue(args, "--name") ?? `gw-${nextContainerSeq}`;
      const egress = flagValue(args, "--network") ?? `${name}-egress`;
      const publishSpec = flagValue(args, "--publish") ?? "127.0.0.1:41520:51820/udp";
      const [hostIp = "127.0.0.1", hostPort = "41520"] = publishSpec.split(":");
      const id = String(nextContainerSeq++).padStart(64, "0");
      const ctr: FakeContainer = {
        id,
        name,
        labels: parseLabels(args),
        egress,
        hostIp,
        hostPort,
        networks: new Set([egress]),
        running: false,
        configured: undefined,
      };
      containers.set(name, ctr);
      networks.get(egress)?.containers.set(id, name);
      return { stdout: `${id}\n`, stderr: "" };
    }

    if (cmd === "start") {
      const name = args[args.length - 1]!;
      const found = containers.get(name);
      if (found === undefined) throw new Error(`No such container: ${name}`);
      found.running = true;
      return { stdout: `${name}\n`, stderr: "" };
    }

    if (cmd === "rm") {
      const ref = args[args.length - 1]!;
      for (const [name, item] of containers.entries()) {
        if (name === ref || item.id === ref) {
          containers.delete(name);
          for (const net of networks.values()) {
            net.containers.delete(item.id);
          }
        }
      }
      return { stdout: ref, stderr: "" };
    }

    if (cmd === "exec") {
      const subCmd = args[args.length - 1]!;
      const nameIdx = args[1] === "-i" ? 2 : 1;
      const name = args[nameIdx]!;
      const found = containers.get(name);
      if (found === undefined) {
        throw new Error(`No such container: ${name}`);
      }
      if (subCmd === "configure") {
        const parsed = decodeGatewayConfigurePayload(JSON.parse(options?.input ?? "{}"));
        found.configured = parsed;
        return { stdout: "ok\n", stderr: "" };
      }
      if (subCmd === "status") {
        if (found.configured === undefined) {
          throw new Error("not configured");
        }
        return {
          stdout: JSON.stringify({
            format: "sealant-resource-gateway-status-v1",
            config: found.configured,
            gateway: "100.127.255.253",
            client: "100.127.255.254",
            dns: "udp-and-tcp",
            peerHandshake: "unverified",
          }),
          stderr: "",
        };
      }
    }

    throw new Error(`Unhandled fake docker command: ${args.join(" ")}`);
  };

  return { runner, containers, networks, commands, attachToReach, detachFromReach };
};

describe("paired-node resource tunnel audit regressions", () => {
  it.live(
    "DockerBoatTunnel replaces owned container on paired-node rekey, preserves Boat conflict default, derives Mend worktree aliases, and removes after unlink",
    () =>
      Effect.gen(function* () {
        const docker = makeFakeDockerHarness();
        const allocations = new Map<string, string>();
        let nextOctet = 10;
        const subnets: ResourceSubnets = {
          allocate: async ({ name, kind }) => {
            const existing = allocations.get(name);
            if (existing !== undefined) return existing;
            const prefix = kind === "reach" ? 27 : 28;
            const oct = nextOctet++;
            const subnet = `172.26.${oct}.0/${prefix}`;
            allocations.set(name, subnet);
            return subnet;
          },
          release: async (name) => {
            allocations.delete(name);
          },
        };

        const detached: Array<string> = [];
        const resources: Pick<ResourceRuntime, "attachExecutor" | "detachExecutor"> = {
          attachExecutor: async (executor, attachments) => {
            docker.attachToReach(executor, attachments);
          },
          detachExecutor: async (executor) => {
            detached.push(executor);
            docker.detachFromReach(executor);
          },
        };

        const boatTunnel = new DockerBoatTunnel({
          gatewayImage: GATEWAY_IMAGE_REF,
          subnets,
          resources,
          publishHost: "127.0.0.1",
          runner: docker.runner,
        });

        let activeLink: ResourceWorkspaceLink | undefined = {
          workspaceId: "ws_mend_1",
          resourceDomainId: "rdm_mend_1",
          worktreeKey: ResourceWorktreeKey.make("wt_123"),
          aliases: null,
        };
        const links: Pick<ResourceLinkRepoService, "linkOfRun"> = {
          linkOfRun: () => Effect.succeed(activeLink),
        };

        // Mend stores worktree-scoped resource instances under `definitionId@worktreeId` keys
        // while keeping clean DNS labels in `spec.alias`.
        const instances: Pick<ResourceInstanceRepoService, "list"> = {
          list: () =>
            Effect.succeed([
              makeWorktreeInstance(
                "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
                "postgres@wt_123",
                "postgres",
                "wt_123",
              ),
              makeWorktreeInstance(
                "1b2c3d4e-5f60-4a6b-8c7d-9e0f1a2b3c4e",
                "redis@wt_other",
                "redis",
                "wt_other",
              ),
            ]),
        };

        const controller = makeDockerPairedNodeGatewayController({
          relayHost: "127.0.0.1",
          gatewayImage: GATEWAY_IMAGE_REF,
          subnets,
          resources,
          links,
          instances,
          tunnel: boatTunnel,
        });

        const gw1 = generateWireGuardKeyPair();
        const peer1 = generateWireGuardKeyPair();

        // 1. Initial prepare succeeds with ONLY the worktree-matched `spec.alias` ("postgres"),
        //    never failing on the compound `postgres@wt_123` key!
        const ensured1 = yield* controller.ensureGateway({
          runId: "run_rekey_1",
          nodeId: "node_1",
          ownerUserId: "usr_alice",
          workspaceId: "ws_mend_1",
          reservationId: "res_1",
          keyGeneration: 1,
          gatewayPrivateKey: gw1.privateKey,
          gatewayPublicKey: gw1.publicKey,
          clientPublicKey: peer1.publicKey,
          gateway: { host: "127.0.0.1", port: 61_512 },
        });
        expect(ensured1.aliases).toEqual(["postgres"]);
        expect(docker.containers.size).toBe(1);
        const firstContainer = [...docker.containers.values()][0]!;
        const initialNetworkCount = docker.networks.size;
        expect(initialNetworkCount).toBe(2);

        // 2. Default Boat behavior (`replaceOnRekey: false`) STILL rejects changed keys!
        const gw2 = generateWireGuardKeyPair();
        const peer2 = generateWireGuardKeyPair();
        const conflict = yield* Effect.result(
          boatTunnel.ensure({
            target: pairedNodeBoatTarget({
              runId: "run_rekey_1",
              nodeId: "node_1",
              workspaceId: "ws_mend_1",
            }),
            privateKey: gw2.privateKey,
            peerKey: peer2.publicKey,
            listenPort: ensured1.gateway.port,
            link: activeLink,
            instances: [],
          }),
        );
        expect(Result.isFailure(conflict)).toBe(true);
        if (Result.isFailure(conflict)) {
          expect(conflict.failure.code).toBe("ownership-conflict");
        }

        // 3. Paired-node key rotation (`replaceOnRekey: true`) removes ONLY the old owned
        //    container, preserves the owned networks, and recreates the gateway cleanly!
        const ensured2 = yield* controller.ensureGateway({
          runId: "run_rekey_1",
          nodeId: "node_1",
          ownerUserId: "usr_alice",
          workspaceId: "ws_mend_1",
          reservationId: "res_1",
          keyGeneration: 2,
          gatewayPrivateKey: gw2.privateKey,
          gatewayPublicKey: gw2.publicKey,
          clientPublicKey: peer2.publicKey,
          reachSubnet: ensured1.reachSubnet,
          gateway: ensured1.gateway,
          replaceOnRekey: true,
        });
        expect(ensured2.aliases).toEqual(["postgres"]);
        expect(docker.containers.size).toBe(1);
        const secondContainer = [...docker.containers.values()][0]!;
        expect(secondContainer.id).not.toBe(firstContainer.id);
        expect(docker.commands).toContainEqual(["rm", "-f", firstContainer.id]);
        expect(docker.networks.size).toBe(initialNetworkCount);
        expect(secondContainer.configured?.peerKey).toBe(peer2.publicKey);

        // 4. Unlink the workspace, then remove the gateway using persisted `workspaceId`:
        //    must succeed even though `links.linkOfRun` now returns `undefined`!
        activeLink = undefined;
        yield* controller.removeGateway({
          runId: "run_rekey_1",
          nodeId: "node_1",
          workspaceId: "ws_mend_1",
        });
        expect(docker.containers.size).toBe(0);
        expect(docker.networks.size).toBe(0);
        expect(detached.length).toBeGreaterThan(0);
      }),
  );

  it.live(
    "sanitizes hostile hub RPC code+message, fails closed without gateway host, retains teardown_pending until both sides settle, cleans revoked-while-down gateways, and refreshes live links",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // 1. Fail-closed unavailable gateway controller
          const unavailable = makeUnavailableGatewayController();
          const gwKey = generateWireGuardKeyPair();
          const peerKey = generateWireGuardKeyPair();
          const unavailEnsure = yield* Effect.result(
            unavailable.ensureGateway({
              runId: "run_unavail",
              nodeId: "node_1",
              ownerUserId: "usr_alice",
              workspaceId: "ws_1",
              reservationId: "res_1",
              keyGeneration: 1,
              gatewayPrivateKey: gwKey.privateKey,
              gatewayPublicKey: gwKey.publicKey,
              clientPublicKey: peerKey.publicKey,
            }),
          );
          expect(Result.isFailure(unavailEnsure)).toBe(true);
          if (Result.isFailure(unavailEnsure)) {
            expect(unavailEnsure.failure.code).toBe("gateway-failed");
          }

          const gatewayUdp = yield* Effect.promise(() => openUdpGateway());
          const backing = Layer.mergeAll(
            ComputeNodesRepoMemory.layerMemory,
            ComputeNodeTunnelsRepoMemory.layer,
            ControlPlaneEventBusLayer.layerMemory,
          );
          const pairingLayer = NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(backing));
          const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backing));
          const clientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(hubLayer));
          const cipherLayer = CredentialCipherLayer.layerFromOptions({
            key: Buffer.alloc(32, 33).toString("base64"),
          });
          const carrierLayer = ResourceTunnelCarrierLayer.layer.pipe(
            Layer.provide(fastCarrierConfig),
          );

          let failRemove = false;
          let dynamicAliases: ReadonlyArray<string> = ["postgres"];
          const removedRuns: Array<string> = [];
          const customGatewayController: PairedNodeGatewayControllerService = {
            ensureGateway: (input) =>
              Effect.succeed({
                gateway: input.gateway ?? { host: "127.0.0.1", port: gatewayUdp.port },
                reachSubnet: input.reachSubnet ?? "172.16.40.32/27",
                aliases: input.aliases ?? dynamicAliases,
              }),
            removeGateway: (input) =>
              failRemove
                ? Effect.fail(
                    new PairedNodeResourceTunnelError({
                      code: "gateway-failed",
                      message: "simulated docker failure",
                    }),
                  )
                : Effect.sync(() => {
                    removedRuns.push(`${input.runId}:${input.workspaceId}`);
                  }),
          };

          const managerLayer = PairedNodeResourceTunnelManagerLayer.layerNoDeps.pipe(
            Layer.provide(
              Layer.mergeAll(
                backing,
                pairingLayer,
                clientLayer,
                carrierLayer,
                Layer.succeed(PairedNodeGatewayController, customGatewayController),
                cipherLayer,
              ),
            ),
          );
          const envLayer = Layer.mergeAll(
            backing,
            pairingLayer,
            hubLayer,
            carrierLayer,
            managerLayer,
          );

          yield* Effect.gen(function* () {
            const hub = yield* NodeWssHub;
            const pairing = yield* NodePairingService;
            const tunnelsRepo = yield* ComputeNodeTunnelsRepo;
            const manager = yield* PairedNodeResourceTunnelManager;

            const mint = yield* pairing.createPairing({
              ownerUserId: "usr_alice",
              name: "alice-pc",
            });
            const node = yield* pairing.exchangePairing({ code: mint.code });
            const sock = new FakeNodeSocket();

            const rpcReqSchema = Schema.Struct({
              method: Schema.String,
              params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
            });
            let teardownResult = true;
            let leakErrorOnConfigure = false;
            const configuredAliasesSeen: Array<ReadonlyArray<string>> = [];

            sock.onFrame = (frame) => {
              if (frame.kind === "rpc-request") {
                const decoded = Schema.decodeUnknownOption(rpcReqSchema)(
                  decodeJsonPayload(frame.payload),
                );
                if (Option.isNone(decoded)) return;
                if (decoded.value.method === "resource-tunnel.configure") {
                  if (leakErrorOnConfigure) {
                    sock.emitFrame(
                      encodeNodeFrame({
                        kind: "rpc-response",
                        streamId: frame.streamId,
                        payload: encodeJsonPayload({
                          ok: false,
                          code: "leak_TOP_SECRET_CODE",
                          message: "leaked TOP_SECRET_KEY_MATERIAL",
                        }),
                      }),
                    );
                    return;
                  }
                  const params = decoded.value.params ?? {};
                  const aliases = Array.isArray(params["aliases"])
                    ? params["aliases"].filter((x): x is string => typeof x === "string")
                    : [];
                  configuredAliasesSeen.push(aliases);
                  sock.emitFrame(
                    encodeNodeFrame({
                      kind: "rpc-response",
                      streamId: frame.streamId,
                      payload: encodeJsonPayload({
                        ok: true,
                        result: {
                          accepted: true,
                          runId: params["runId"],
                          streamId: params["streamId"],
                          keyGeneration: params["keyGeneration"] ?? 1,
                          extraSensitiveField: "SHOULD_BE_STRIPPED",
                        },
                      }),
                    }),
                  );
                } else if (decoded.value.method === "resource-tunnel.teardown") {
                  const params = decoded.value.params ?? {};
                  sock.emitFrame(
                    encodeNodeFrame({
                      kind: "rpc-response",
                      streamId: frame.streamId,
                      payload: encodeJsonPayload({
                        ok: true,
                        result: {
                          tornDown: teardownResult,
                          runId: params["runId"],
                          streamId: params["streamId"],
                        },
                      }),
                    }),
                  );
                }
              }
            };

            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: sock,
              }),
            );
            yield* hub
              .isConnected(node.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );

            // 2. Hub-level RPC sanitization strips BOTH `code` and `message` BEFORE span ends!
            leakErrorOnConfigure = true;
            const rawHubErr = yield* Effect.result(
              hub.callRpc({
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                request: {
                  method: "resource-tunnel.configure",
                  params: {
                    format: "sealant-node-resource-tunnel-v1",
                    runId: "run_hub_sanitize",
                    nodeId: node.node.id,
                    streamId: 5,
                    keyGeneration: 1,
                    tunnelCidr: "100.127.255.252/30",
                    gatewayIp: "100.127.255.253",
                    clientIp: "100.127.255.254",
                    dnsIp: "100.127.255.253",
                    mtu: 1380,
                    keepaliveSeconds: 25,
                    gatewayPublicKey: gwKey.publicKey,
                    clientPublicKey: peerKey.publicKey,
                    clientPrivateKey: Redacted.value(peerKey.privateKey),
                    reachSubnet: "172.16.40.32/27",
                    allowedIps: ["172.16.40.32/27", "100.127.255.253/32"],
                    aliases: ["postgres"],
                  },
                },
              }),
            );
            expect(Result.isFailure(rawHubErr)).toBe(true);
            if (Result.isFailure(rawHubErr)) {
              expect(rawHubErr.failure).toBeInstanceOf(NodeRpcError);
              if (rawHubErr.failure instanceof NodeRpcError) {
                expect(rawHubErr.failure.code).toBe("tunnel-rpc-failed");
                expect(rawHubErr.failure.code).not.toContain("TOP_SECRET");
                expect(rawHubErr.failure.message).not.toContain("TOP_SECRET");
              }
            }
            leakErrorOnConfigure = false;

            // 3. Prepare + live `refreshWorkspaceLinks` pushes updated aliases to gateway + PC!
            const prepared = yield* manager.prepare({
              runId: "run_live_links",
              workspaceId: "ws_live_1",
              nodeId: node.node.id,
              ownerUserId: "usr_alice",
              reachSubnet: "172.16.40.32/27",
              gateway: { host: "127.0.0.1", port: gatewayUdp.port },
            });
            expect(prepared.status.aliases).toEqual(["postgres"]);
            dynamicAliases = ["postgres", "redis"];
            const refreshed = yield* manager.refreshWorkspaceLinks("ws_live_1");
            expect(refreshed).toBe(1);
            expect(configuredAliasesSeen[configuredAliasesSeen.length - 1]).toEqual([
              "postgres",
              "redis",
            ]);
            expect((yield* tunnelsRepo.getByRunId("run_live_links"))?.aliasesJson).toEqual([
              "postgres",
              "redis",
            ]);

            // 4. `tornDown: false` AND failed Docker removal BOTH keep row in `teardown_pending`
            //    and `close` returns `{ closed: false, pending: true }` until both sides settle!
            failRemove = true;
            teardownResult = false;
            const closePending = yield* manager.close({
              runId: "run_live_links",
              nodeId: node.node.id,
              ownerUserId: "usr_alice",
            });
            expect(closePending).toEqual({ closed: false, pending: true });
            const stuckBoth = yield* tunnelsRepo.getByRunId("run_live_links");
            expect(stuckBoth?.state).toBe("teardown_pending");
            expect(stuckBoth?.gatewayRemovedAt).toBeNull();
            expect(stuckBoth?.peerTornDownAt).toBeNull();

            // Gateway recovers first -> `gatewayRemovedAt` stamped, still `teardown_pending`!
            failRemove = false;
            yield* manager.reconcile();
            const afterGwOnly = yield* tunnelsRepo.getByRunId("run_live_links");
            expect(afterGwOnly?.state).toBe("teardown_pending");
            expect(afterGwOnly?.gatewayRemovedAt).not.toBeNull();
            expect(afterGwOnly?.peerTornDownAt).toBeNull();

            // PC returns `tornDown: true` -> converges to `closed`!
            teardownResult = true;
            yield* manager.reconcile();
            expect((yield* tunnelsRepo.getByRunId("run_live_links"))?.state).toBe("closed");

            // 5. Lease-protected `preparing` row is NOT touched by sweep, while lease-expired
            //    stranded `preparing` row IS atomically claimed, removed, torn down, and closed!
            const now = new Date();
            yield* tunnelsRepo.createPreparing({
              runId: "run_active_prep_lease",
              workspaceId: "ws_active_prep",
              nodeId: node.node.id,
              ownerUserId: "usr_alice",
              reservationId: "res_active_prep",
              streamId: 98,
              keyGeneration: 1,
              reachSubnet: "172.16.41.0/27",
              aliases: ["postgres"],
              gatewayHost: "127.0.0.1",
              gatewayPort: 61_601,
              gatewayPublicKey: gwKey.publicKey,
              clientPublicKey: peerKey.publicKey,
              sealedKeys: "sealed",
              prepareLeaseUntil: new Date(now.getTime() + 60_000),
              now,
            });
            yield* tunnelsRepo.createPreparing({
              runId: "run_stranded_prep",
              workspaceId: "ws_stranded",
              nodeId: node.node.id,
              ownerUserId: "usr_alice",
              reservationId: "res_stranded",
              streamId: 99,
              keyGeneration: 1,
              reachSubnet: "172.16.41.32/27",
              aliases: ["postgres"],
              gatewayHost: "127.0.0.1",
              gatewayPort: gatewayUdp.port,
              gatewayPublicKey: gwKey.publicKey,
              clientPublicKey: peerKey.publicKey,
              sealedKeys: "sealed",
              prepareLeaseUntil: new Date(now.getTime() - 1_000),
              now,
            });
            yield* manager.reconcile();
            expect((yield* tunnelsRepo.getByRunId("run_active_prep_lease"))?.state).toBe(
              "preparing",
            );
            expect((yield* tunnelsRepo.getByRunId("run_stranded_prep"))?.state).toBe("closed");
            expect(removedRuns).toContain("run_stranded_prep:ws_stranded");
            yield* tunnelsRepo.abortPrepare("run_active_prep_lease");

            // 6. Revocation while worker is down: `markNodeRevoked` stamps `peerTornDownAt` and
            //    leaves `teardown_pending` (`gatewayRemovedAt === null`) so restarted worker's
            //    `reconcile()` removes the Docker gateway and transitions to `closed`!
            yield* manager.prepare({
              runId: "run_revoked_down",
              workspaceId: "ws_revoked_down",
              nodeId: node.node.id,
              ownerUserId: "usr_alice",
              reachSubnet: "172.16.42.32/27",
              gateway: { host: "127.0.0.1", port: gatewayUdp.port },
            });
            yield* tunnelsRepo.markNodeRevoked({ nodeId: node.node.id, now: new Date() });
            const pendingAfterRevoke = yield* tunnelsRepo.getByRunId("run_revoked_down");
            expect(pendingAfterRevoke?.state).toBe("teardown_pending");
            expect(pendingAfterRevoke?.peerTornDownAt).not.toBeNull();
            expect(pendingAfterRevoke?.gatewayRemovedAt).toBeNull();

            yield* manager.reconcile();
            const closedAfterWorkerBoot = yield* tunnelsRepo.getByRunId("run_revoked_down");
            expect(closedAfterWorkerBoot?.state).toBe("closed");
            expect(closedAfterWorkerBoot?.gatewayRemovedAt).not.toBeNull();
            expect(removedRuns).toContain("run_revoked_down:ws_revoked_down");
          }).pipe(Effect.provide(envLayer));
        }),
      ),
  );

  it.live(
    "PairedNodeRuntimeAdapter persists teardown_pending on offline stop and propagates recover resource-tunnel errors with runIdResolver",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const gatewayUdp = yield* Effect.promise(() => openUdpGateway());
          const backing = Layer.mergeAll(
            ComputeNodesRepoMemory.layerMemory,
            ComputeNodeTunnelsRepoMemory.layer,
            ControlPlaneEventBusLayer.layerMemory,
          );
          const pairingLayer = NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(backing));
          const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backing));
          const clientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(hubLayer));
          const cipherLayer = CredentialCipherLayer.layerFromOptions({
            key: Buffer.alloc(32, 44).toString("base64"),
          });
          const carrierLayer = ResourceTunnelCarrierLayer.layer.pipe(
            Layer.provide(fastCarrierConfig),
          );

          let failEnsure = false;
          const removedRuns: Array<string> = [];
          const gatewayController = makePassthroughGatewayController({
            onRemove: (input) =>
              Effect.sync(() => {
                removedRuns.push(input.runId);
              }),
          });
          const gatedController: PairedNodeGatewayControllerService = {
            ensureGateway: (input) =>
              failEnsure
                ? Effect.fail(
                    new PairedNodeResourceTunnelError({
                      code: "gateway-failed",
                      message: "gateway down during recover",
                    }),
                  )
                : gatewayController.ensureGateway({
                    ...input,
                    reachSubnet: input.reachSubnet ?? "172.16.50.32/27",
                    aliases: input.aliases ?? ["postgres"],
                    gateway: input.gateway ?? { host: "127.0.0.1", port: gatewayUdp.port },
                  }),
            removeGateway: gatewayController.removeGateway,
          };

          const managerLayer = PairedNodeResourceTunnelManagerLayer.layerNoDeps.pipe(
            Layer.provide(
              Layer.mergeAll(
                backing,
                pairingLayer,
                clientLayer,
                carrierLayer,
                Layer.succeed(PairedNodeGatewayController, gatedController),
                cipherLayer,
              ),
            ),
          );
          const envLayer = Layer.mergeAll(
            backing,
            pairingLayer,
            hubLayer,
            clientLayer,
            carrierLayer,
            managerLayer,
          );

          yield* Effect.gen(function* () {
            const hub = yield* NodeWssHub;
            const pairing = yield* NodePairingService;
            const tunnelsRepo = yield* ComputeNodeTunnelsRepo;
            const manager = yield* PairedNodeResourceTunnelManager;

            const mint = yield* pairing.createPairing({
              ownerUserId: "usr_alice",
              name: "alice-pc",
            });
            const node = yield* pairing.exchangePairing({ code: mint.code });

            const links: Pick<ResourceLinkRepoService, "linkOfRun"> = {
              linkOfRun: (runId: string) =>
                Effect.succeed(
                  runId === "run_offline_stop" || runId === "run_recover_err"
                    ? ({
                        workspaceId: "ws_alice",
                        resourceDomainId: "rdm_alice",
                        worktreeKey: ResourceWorktreeKey.make("main"),
                        aliases: null,
                      } satisfies ResourceWorkspaceLink)
                    : undefined,
                ),
            };

            const lifecycle = makePairedNodeResourceTunnelLifecycle({ links, manager });
            const resourceIdStop = formatPairedNodeResourceId(node.node.id, "ctr_stop");
            const resourceIdRecover = formatPairedNodeResourceId(node.node.id, "ctr_recover");

            const adapterService = yield* PairedNodeRuntimeAdapterLayer.makeWith({
              ownerResolver: () => Effect.succeed("usr_alice"),
              runIdResolver: (resId) =>
                Effect.succeed(
                  resId === resourceIdStop
                    ? "run_offline_stop"
                    : resId === resourceIdRecover
                      ? "run_recover_err"
                      : undefined,
                ),
              resourceTunnel: lifecycle,
            });

            // Prepare an active tunnel while online, then take the node offline.
            const sock1 = new FakeNodeSocket();
            sock1.onFrame = (frame) => {
              if (frame.kind === "rpc-request") {
                const decoded = decodeTestRpcRequest(decodeJsonPayload(frame.payload));
                if (
                  Option.isSome(decoded) &&
                  decoded.value.method === "resource-tunnel.configure"
                ) {
                  sock1.emitFrame(
                    encodeNodeFrame({
                      kind: "rpc-response",
                      streamId: frame.streamId,
                      payload: encodeJsonPayload({
                        ok: true,
                        result: {
                          accepted: true,
                          runId: decoded.value.params?.["runId"],
                          streamId: decoded.value.params?.["streamId"],
                          keyGeneration: decoded.value.params?.["keyGeneration"] ?? 1,
                        },
                      }),
                    }),
                  );
                }
              }
            };
            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: sock1,
              }),
            );
            yield* hub
              .isConnected(node.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );

            yield* manager.prepare({
              runId: "run_offline_stop",
              workspaceId: "ws_alice",
              nodeId: node.node.id,
              ownerUserId: "usr_alice",
            });
            sock1.close(1001, "offline");
            yield* hub
              .isConnected(node.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => !ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );

            // 1. Offline `stop` MUST persist `teardown_pending` and remove server gateway!
            const stopOutcome = yield* Effect.result(
              adapterService.adapter.stop({
                resourceId: resourceIdStop,
                ownerUserId: "usr_alice",
              }),
            );
            expect(Result.isFailure(stopOutcome)).toBe(true);
            const rowAfterOfflineStop = yield* tunnelsRepo.getByRunId("run_offline_stop");
            expect(rowAfterOfflineStop?.state).toBe("teardown_pending");
            expect(rowAfterOfflineStop?.gatewayRemovedAt).not.toBeNull();
            expect(removedRuns).toContain("run_offline_stop");

            // 2. Reconnect node, fail gateway on recover, omit `input.runId` -> `recover` MUST
            //    resolve `runId` via `runIdResolver` AND propagate the tunnel failure!
            const sock2 = new FakeNodeSocket();
            sock2.onFrame = (frame) => {
              if (frame.kind === "rpc-request") {
                const decoded = decodeTestRpcRequest(decodeJsonPayload(frame.payload));
                if (Option.isSome(decoded) && decoded.value.method === "recover") {
                  sock2.emitFrame(
                    encodeNodeFrame({
                      kind: "rpc-response",
                      streamId: frame.streamId,
                      payload: encodeJsonPayload({
                        ok: true,
                        result: { outcome: "restarted" },
                      }),
                    }),
                  );
                }
              }
            };
            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: sock2,
              }),
            );
            yield* hub
              .isConnected(node.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );

            failEnsure = true;
            const recoverOutcome = yield* Effect.result(
              adapterService.adapter.recover!({
                resourceId: resourceIdRecover,
                ownerUserId: "usr_alice",
              }),
            );
            expect(Result.isFailure(recoverOutcome)).toBe(true);
            if (Result.isFailure(recoverOutcome)) {
              expect(recoverOutcome.failure.message).toContain("gateway down during recover");
            }

            // 3. `runIdResolver` storage failure MUST fail `stop` (never silently skip teardown!).
            const failingLookupAdapter = yield* PairedNodeRuntimeAdapterLayer.makeWith({
              ownerResolver: () => Effect.succeed("usr_alice"),
              runIdResolver: () => Effect.fail(new Error("postgres lookup timeout")),
              resourceTunnel: lifecycle,
            });
            const lookupFailStop = yield* Effect.result(
              failingLookupAdapter.adapter.stop({
                resourceId: resourceIdStop,
                ownerUserId: "usr_alice",
              }),
            );
            expect(Result.isFailure(lookupFailStop)).toBe(true);
            if (Result.isFailure(lookupFailStop)) {
              expect(lookupFailStop.failure.message).toContain("postgres lookup timeout");
            }

            // 4. `makeUnavailableResourceTunnelLifecycle`: allows unlinked runs, fails closed for
            //    linked runs and for stopping runs with active tunnels!
            const unavailLifecycle = makeUnavailableResourceTunnelLifecycle({
              links,
              tunnelsRepo,
            });
            expect(
              yield* unavailLifecycle.prepareForLaunch({
                runId: "run_unlinked_ok",
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
              }),
            ).toBeUndefined();
            const linkedBlocked = yield* Effect.result(
              unavailLifecycle.prepareForLaunch({
                runId: "run_offline_stop",
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
              }),
            );
            expect(Result.isFailure(linkedBlocked)).toBe(true);
            const activeStopBlocked = yield* Effect.result(
              unavailLifecycle.teardownForStop({
                runId: "run_offline_stop",
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
              }),
            );
            expect(Result.isFailure(activeStopBlocked)).toBe(true);
          }).pipe(Effect.provide(envLayer));
        }),
      ),
  );

  it.live(
    "preserves healthy tunnels on storage lookup errors, rejects mismatched hub ack identity, converges offline link updates on reconnect, and resumes interrupted key rotations",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const gatewayUdp = yield* Effect.promise(() => openUdpGateway());
          const memNodes = yield* ComputeNodesRepoMemory.makeMemory;
          let failNodeLookups = false;
          const flakyNodesLayer = Layer.succeed(ComputeNodesRepo, {
            ...memNodes,
            getNodeById: (nodeId) =>
              failNodeLookups
                ? Effect.fail(
                    new ComputeNodeRepoUnexpectedError({
                      operation: "getNodeById",
                      message: "transient postgres error",
                      cause: new Error("ECONNRESET"),
                    }),
                  )
                : memNodes.getNodeById(nodeId),
          });
          const backing = Layer.mergeAll(
            flakyNodesLayer,
            ComputeNodeTunnelsRepoMemory.layer,
            ControlPlaneEventBusLayer.layerMemory,
          );
          const pairingLayer = NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(backing));
          const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backing));
          const clientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(hubLayer));
          const cipherLayer = CredentialCipherLayer.layerFromOptions({
            key: Buffer.alloc(32, 55).toString("base64"),
          });
          const carrierLayer = ResourceTunnelCarrierLayer.layer.pipe(
            Layer.provide(fastCarrierConfig),
          );

          let dynamicAliases: ReadonlyArray<string> = ["postgres"];
          const ensuredGens: Array<number> = [];
          const customGateway: PairedNodeGatewayControllerService = {
            gatewayHostId: "gw-test-host",
            relayHost: "127.0.0.1",
            ensureGateway: (input) =>
              Effect.sync(() => {
                ensuredGens.push(input.keyGeneration);
                return {
                  gateway: input.gateway ?? { host: "127.0.0.1", port: gatewayUdp.port },
                  reachSubnet: input.reachSubnet ?? "172.16.60.32/27",
                  aliases: input.aliases ?? dynamicAliases,
                };
              }),
            removeGateway: () => Effect.void,
          };

          const managerLayer = PairedNodeResourceTunnelManagerLayer.layerNoDeps.pipe(
            Layer.provide(
              Layer.mergeAll(
                backing,
                pairingLayer,
                clientLayer,
                carrierLayer,
                Layer.succeed(PairedNodeGatewayController, customGateway),
                cipherLayer,
              ),
            ),
          );
          const envLayer = Layer.mergeAll(
            backing,
            pairingLayer,
            hubLayer,
            carrierLayer,
            managerLayer,
          );

          yield* Effect.gen(function* () {
            const hub = yield* NodeWssHub;
            const pairing = yield* NodePairingService;
            const tunnelsRepo = yield* ComputeNodeTunnelsRepo;
            const manager = yield* PairedNodeResourceTunnelManager;

            const mint = yield* pairing.createPairing({
              ownerUserId: "usr_alice",
              name: "alice-pc",
            });
            const node = yield* pairing.exchangePairing({ code: mint.code });

            let spoofWrongRunIdAck = false;
            const configuredPushes: Array<{
              readonly keyGeneration: number;
              readonly aliases: ReadonlyArray<string>;
            }> = [];

            const attachSocket = () => {
              const sock = new FakeNodeSocket();
              sock.onFrame = (frame) => {
                if (frame.kind !== "rpc-request") return;
                const decoded = decodeTestRpcRequest(decodeJsonPayload(frame.payload));
                if (Option.isNone(decoded)) return;
                const params = decoded.value.params ?? {};
                if (decoded.value.method === "resource-tunnel.configure") {
                  const aliases = Array.isArray(params["aliases"])
                    ? params["aliases"].filter((x): x is string => typeof x === "string")
                    : [];
                  const keyGeneration =
                    typeof params["keyGeneration"] === "number" ? params["keyGeneration"] : 1;
                  configuredPushes.push({ keyGeneration, aliases });
                  sock.emitFrame(
                    encodeNodeFrame({
                      kind: "rpc-response",
                      streamId: frame.streamId,
                      payload: encodeJsonPayload({
                        ok: true,
                        result: {
                          accepted: true,
                          runId: spoofWrongRunIdAck ? "SPOOFED_RUN_ID" : params["runId"],
                          streamId: params["streamId"],
                          keyGeneration,
                        },
                      }),
                    }),
                  );
                } else if (decoded.value.method === "resource-tunnel.teardown") {
                  sock.emitFrame(
                    encodeNodeFrame({
                      kind: "rpc-response",
                      streamId: frame.streamId,
                      payload: encodeJsonPayload({
                        ok: true,
                        result: {
                          tornDown: true,
                          runId: spoofWrongRunIdAck ? "SPOOFED_RUN_ID" : params["runId"],
                          streamId: params["streamId"],
                        },
                      }),
                    }),
                  );
                }
              };
              return sock;
            };

            const sock1 = attachSocket();
            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: sock1,
              }),
            );
            yield* hub
              .isConnected(node.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );

            // 1. Hub RPC ack identity mismatch is rejected with `invalid-ack` inside NodeWssHub!
            const gwKey = generateWireGuardKeyPair();
            const peerKey = generateWireGuardKeyPair();
            spoofWrongRunIdAck = true;
            const spoofedConfigure = yield* Effect.result(
              hub.callRpc({
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                request: {
                  method: "resource-tunnel.configure",
                  params: {
                    format: "sealant-node-resource-tunnel-v1",
                    runId: "run_expected_id",
                    nodeId: node.node.id,
                    streamId: 7,
                    keyGeneration: 1,
                    tunnelCidr: "100.127.255.252/30",
                    gatewayIp: "100.127.255.253",
                    clientIp: "100.127.255.254",
                    dnsIp: "100.127.255.253",
                    mtu: 1380,
                    keepaliveSeconds: 25,
                    gatewayPublicKey: gwKey.publicKey,
                    clientPublicKey: peerKey.publicKey,
                    clientPrivateKey: Redacted.value(peerKey.privateKey),
                    reachSubnet: "172.16.60.32/27",
                    allowedIps: ["172.16.60.32/27", "100.127.255.253/32"],
                    aliases: ["postgres"],
                  },
                },
              }),
            );
            expect(Result.isFailure(spoofedConfigure)).toBe(true);
            if (Result.isFailure(spoofedConfigure)) {
              expect(spoofedConfigure.failure).toBeInstanceOf(NodeRpcError);
              if (spoofedConfigure.failure instanceof NodeRpcError) {
                expect(spoofedConfigure.failure.code).toBe("invalid-ack");
              }
            }
            const spoofedTeardown = yield* Effect.result(
              hub.callRpc({
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                request: {
                  method: "resource-tunnel.teardown",
                  params: {
                    runId: "run_expected_id",
                    nodeId: node.node.id,
                    streamId: 7,
                    keyGeneration: 1,
                  },
                },
              }),
            );
            expect(Result.isFailure(spoofedTeardown)).toBe(true);
            if (Result.isFailure(spoofedTeardown)) {
              expect(spoofedTeardown.failure).toBeInstanceOf(NodeRpcError);
              if (spoofedTeardown.failure instanceof NodeRpcError) {
                expect(spoofedTeardown.failure.code).toBe("invalid-ack");
              }
            }
            spoofWrongRunIdAck = false;

            // 2. Prepare active tunnel -> simulate transient storage error on `getNodeById` ->
            //    `reconcile()` MUST NOT revoke or destroy the healthy active tunnel!
            yield* manager.prepare({
              runId: "run_resilient",
              workspaceId: "ws_resilient",
              nodeId: node.node.id,
              ownerUserId: "usr_alice",
              reachSubnet: "172.16.60.32/27",
              gateway: { host: "127.0.0.1", port: gatewayUdp.port },
            });
            failNodeLookups = true;
            yield* manager.reconcile();
            expect((yield* tunnelsRepo.getByRunId("run_resilient"))?.state).toBe("active");
            failNodeLookups = false;

            // 3. Offline link update: PC disconnects, aliases change to ["postgres", "redis"],
            //    `refreshWorkspaceLinks` updates gateway & `aliasesJson` while `peerAckedAliasesJson`
            //    stays ["postgres"]; on reconnect + reconcile, PC receives the missed update!
            sock1.close(1001, "offline");
            yield* hub
              .isConnected(node.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => !ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );
            dynamicAliases = ["postgres", "redis"];
            yield* manager.refreshWorkspaceLinks("ws_resilient");
            const afterOfflineLink = yield* tunnelsRepo.getByRunId("run_resilient");
            expect(afterOfflineLink?.aliasesJson).toEqual(["postgres", "redis"]);
            expect(afterOfflineLink?.peerAckedAliasesJson).toEqual(["postgres"]);

            const sock2 = attachSocket();
            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: sock2,
              }),
            );
            yield* hub
              .isConnected(node.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );
            yield* manager.reconcile();
            const afterReconnectLink = yield* tunnelsRepo.getByRunId("run_resilient");
            expect(afterReconnectLink?.peerAckedAliasesJson).toEqual(["postgres", "redis"]);
            expect(configuredPushes[configuredPushes.length - 1]).toEqual({
              keyGeneration: 1,
              aliases: ["postgres", "redis"],
            });

            // 4. Interrupted key rotation while PC is offline: server gateway rotates to gen 2,
            //    PC configure fails offline; offline `refreshWorkspaceLinks` MUST NOT downgrade
            //    gateway back to gen 1; on reconnect + reconcile, pending gen 2 resumes & commits!
            sock2.close(1001, "offline-for-rotate");
            yield* hub
              .isConnected(node.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => !ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );
            const offlineRotate = yield* Effect.result(
              manager.rotateKeys({
                runId: "run_resilient",
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
              }),
            );
            expect(Result.isFailure(offlineRotate)).toBe(true);
            expect((yield* tunnelsRepo.getByRunId("run_resilient"))?.pendingKeyGeneration).toBe(2);

            const gensBeforeOfflineRefresh = ensuredGens.length;
            yield* manager.refreshWorkspaceLinks("ws_resilient");
            // Did NOT downgrade gateway back to gen 1 while pending gen 2 awaits PC reconnect!
            expect(ensuredGens.slice(gensBeforeOfflineRefresh)).not.toContain(1);

            // Re-prepare while pending rotation cannot finish MUST fail closed without falling
            // back to ensuring the gateway with the previous generation (gen 1)!
            const gensBeforeReprepare = ensuredGens.length;
            const reprepareDuringPending = yield* Effect.result(
              manager.prepare({
                runId: "run_resilient",
                workspaceId: "ws_resilient",
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                reachSubnet: "172.16.60.32/27",
                gateway: { host: "127.0.0.1", port: gatewayUdp.port },
              }),
            );
            expect(Result.isFailure(reprepareDuringPending)).toBe(true);
            expect(ensuredGens.slice(gensBeforeReprepare)).not.toContain(1);

            const sock3 = attachSocket();
            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: sock3,
              }),
            );
            yield* hub
              .isConnected(node.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );
            yield* manager.reconcile();
            const afterResumedRotate = yield* tunnelsRepo.getByRunId("run_resilient");
            expect(afterResumedRotate?.keyGeneration).toBe(2);
            expect(afterResumedRotate?.pendingKeyGeneration).toBeNull();
            expect(configuredPushes[configuredPushes.length - 1]?.keyGeneration).toBe(2);

            // 5. Foreign gatewayHostId teardown row MUST NOT be removed or stamped `gatewayRemovedAt`
            //    by a worker running on a different gateway host!
            const foreignNow = new Date();
            yield* tunnelsRepo.createPreparing({
              runId: "run_foreign_host",
              workspaceId: "ws_foreign",
              nodeId: node.node.id,
              ownerUserId: "usr_alice",
              reservationId: "res_foreign",
              streamId: 88,
              keyGeneration: 1,
              reachSubnet: "172.16.61.32/27",
              aliases: ["postgres"],
              gatewayHostId: "gw-other-host",
              gatewayHost: "127.0.0.1",
              gatewayPort: 61_777,
              gatewayPublicKey: gwKey.publicKey,
              clientPublicKey: peerKey.publicKey,
              sealedKeys: "sealed-foreign",
              prepareLeaseUntil: new Date(foreignNow.getTime() - 1_000),
              now: foreignNow,
            });
            yield* manager.reconcile();
            const foreignAfter = yield* tunnelsRepo.getByRunId("run_foreign_host");
            expect(foreignAfter?.state).toBe("teardown_pending");
            expect(foreignAfter?.gatewayRemovedAt).toBeNull();

            // 6. `pushToNode: false` does NOT record peerAckedAliases or commit unacked rotation!
            const noPushPrepared = yield* manager.prepare({
              runId: "run_no_push",
              workspaceId: "ws_no_push",
              nodeId: node.node.id,
              ownerUserId: "usr_alice",
              reachSubnet: "172.16.62.32/27",
              gateway: { host: "127.0.0.1", port: 61_778 },
              pushToNode: false,
            });
            expect(noPushPrepared.status.keyGeneration).toBe(1);
            expect((yield* tunnelsRepo.getByRunId("run_no_push"))?.peerAckedAliasesJson).toBeNull();

            const noPushRotate = yield* manager.rotateKeys({
              runId: "run_no_push",
              nodeId: node.node.id,
              ownerUserId: "usr_alice",
              pushToNode: false,
            });
            expect(noPushRotate.keyGeneration).toBe(1);
            const rowAfterNoPushRotate = yield* tunnelsRepo.getByRunId("run_no_push");
            expect(rowAfterNoPushRotate?.keyGeneration).toBe(1);
            expect(rowAfterNoPushRotate?.pendingKeyGeneration).toBe(2);
          }).pipe(Effect.provide(envLayer));
        }),
      ),
  );

  it.live(
    "serializes uninterruptible Docker ensure before interrupt rollback and checks recover tunnel prerequisites BEFORE sending recover RPC",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const gatewayUdp = yield* Effect.promise(() => openUdpGateway());
          const backing = Layer.mergeAll(
            ComputeNodesRepoMemory.layerMemory,
            ComputeNodeTunnelsRepoMemory.layer,
            ControlPlaneEventBusLayer.layerMemory,
          );
          const pairingLayer = NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(backing));
          const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backing));
          const clientLayer = NodeWssHubLayer.clientLayer.pipe(Layer.provide(hubLayer));
          const cipherLayer = CredentialCipherLayer.layerFromOptions({
            key: Buffer.alloc(32, 66).toString("base64"),
          });
          const carrierLayer = ResourceTunnelCarrierLayer.layer.pipe(
            Layer.provide(fastCarrierConfig),
          );

          const orderEvents: Array<string> = [];
          const slowGateway: PairedNodeGatewayControllerService = {
            available: true,
            gatewayHostId: "gw-slow",
            relayHost: "127.0.0.1",
            ensureGateway: (input) =>
              Effect.gen(function* () {
                orderEvents.push("ensure-start");
                yield* Effect.sleep("40 millis");
                orderEvents.push("ensure-end");
                return {
                  gateway: { host: "127.0.0.1", port: gatewayUdp.port },
                  reachSubnet: "172.16.70.32/27",
                  aliases: input.runId === "run_expect_pre_link" ? [] : ["postgres"],
                };
              }),
            removeGateway: () =>
              Effect.sync(() => {
                orderEvents.push("remove");
              }),
          };

          const managerLayer = PairedNodeResourceTunnelManagerLayer.layerNoDeps.pipe(
            Layer.provide(
              Layer.mergeAll(
                backing,
                pairingLayer,
                clientLayer,
                carrierLayer,
                Layer.succeed(PairedNodeGatewayController, slowGateway),
                cipherLayer,
              ),
            ),
          );
          const envLayer = Layer.mergeAll(
            backing,
            pairingLayer,
            hubLayer,
            clientLayer,
            carrierLayer,
            managerLayer,
          );

          yield* Effect.gen(function* () {
            const hub = yield* NodeWssHub;
            const pairing = yield* NodePairingService;
            const tunnelsRepo = yield* ComputeNodeTunnelsRepo;
            const manager = yield* PairedNodeResourceTunnelManager;

            const mint = yield* pairing.createPairing({
              ownerUserId: "usr_alice",
              name: "alice-pc",
            });
            const node = yield* pairing.exchangePairing({ code: mint.code });

            let recoverRpcCount = 0;
            const sock = new FakeNodeSocket();
            sock.onFrame = (frame) => {
              if (frame.kind !== "rpc-request") return;
              const decoded = decodeTestRpcRequest(decodeJsonPayload(frame.payload));
              if (Option.isNone(decoded)) return;
              if (decoded.value.method === "recover") {
                recoverRpcCount += 1;
                sock.emitFrame(
                  encodeNodeFrame({
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({ ok: true, result: { outcome: "restarted" } }),
                  }),
                );
              } else if (decoded.value.method === "resource-tunnel.configure") {
                const params = decoded.value.params ?? {};
                sock.emitFrame(
                  encodeNodeFrame({
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({
                      ok: true,
                      result: {
                        accepted: true,
                        runId: params["runId"],
                        streamId: params["streamId"],
                        keyGeneration: params["keyGeneration"] ?? 1,
                      },
                    }),
                  }),
                );
              }
            };
            yield* Effect.forkScoped(
              hub.attachConnection({
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: sock,
              }),
            );
            yield* hub
              .isConnected(node.node.id)
              .pipe(
                Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("5 seconds"),
              );

            // 1. Interrupting `prepare` mid-`ensureGateway` MUST let uninterruptible Docker
            //    ensure finish cleanly BEFORE rollback's `removeGateway` executes!
            const fib = yield* Effect.forkChild(
              manager.prepare({
                runId: "run_unint_ensure",
                workspaceId: "ws_unint",
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                reachSubnet: "172.16.70.32/27",
                gateway: { host: "127.0.0.1", port: gatewayUdp.port },
              }),
            );
            yield* Effect.sleep("15 millis");
            yield* Fiber.interrupt(fib);
            expect(orderEvents).toEqual(["ensure-start", "ensure-end", "remove"]);

            // 2. Worker missing custody checks prerequisites BEFORE issuing restart-capable
            //    `recover` RPC so the linked workspace is NEVER restarted without its tunnel!
            const links: Pick<ResourceLinkRepoService, "linkOfRun"> = {
              linkOfRun: (runId) =>
                Effect.succeed(
                  runId === "run_linked_recover"
                    ? ({
                        workspaceId: "ws_linked",
                        resourceDomainId: "rdm_linked",
                        worktreeKey: ResourceWorktreeKey.make("main"),
                        aliases: null,
                      } satisfies ResourceWorkspaceLink)
                    : undefined,
                ),
            };
            const unavailLifecycle = makeUnavailableResourceTunnelLifecycle({ links, tunnelsRepo });
            const resourceId = formatPairedNodeResourceId(node.node.id, "ctr_linked");
            const adapter = yield* PairedNodeRuntimeAdapterLayer.makeWith({
              ownerResolver: () => Effect.succeed("usr_alice"),
              runIdResolver: () => Effect.succeed("run_linked_recover"),
              resourceTunnel: unavailLifecycle,
            });
            const recoverAttempt = yield* Effect.result(
              adapter.adapter.recover!({
                resourceId,
                ownerUserId: "usr_alice",
              }),
            );
            expect(Result.isFailure(recoverAttempt)).toBe(true);
            expect(recoverRpcCount).toBe(0);

            // 3. `expectResources: true` prepares a tunnel with `aliases: []` BEFORE a resource
            //    link row exists when a gateway is configured, while installs without custody or
            //    without a gateway still launch unlinked default runs cleanly (`undefined`).
            expect(
              yield* unavailLifecycle.prepareForLaunch({
                runId: "run_explicit_none",
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                expectResources: false,
              }),
            ).toBeUndefined();
            expect(
              yield* unavailLifecycle.prepareForLaunch({
                runId: "run_expect_no_custody",
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                expectResources: true,
              }),
            ).toBeUndefined();

            const noGatewayLifecycle = makePairedNodeResourceTunnelLifecycle({
              links,
              manager: { ...manager, gatewayAvailable: false },
              tunnelsRepo,
            });
            expect(
              yield* noGatewayLifecycle.prepareForLaunch({
                runId: "run_expect_no_gateway",
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                expectResources: true,
              }),
            ).toBeUndefined();

            const prodLifecycle = makePairedNodeResourceTunnelLifecycle({
              links,
              manager,
              tunnelsRepo,
            });
            expect(
              yield* prodLifecycle.prepareForLaunch({
                runId: "run_none_skipped",
                nodeId: node.node.id,
                ownerUserId: "usr_alice",
                expectResources: false,
              }),
            ).toBeUndefined();
            const preLinked = yield* prodLifecycle.prepareForLaunch({
              runId: "run_expect_pre_link",
              workspaceId: "ws_pre_link",
              nodeId: node.node.id,
              ownerUserId: "usr_alice",
              expectResources: true,
            });
            expect(preLinked).toBeDefined();
            expect(preLinked?.aliases).toEqual([]);
            expect(preLinked?.keyGeneration).toBe(1);
          }).pipe(Effect.provide(envLayer));
        }),
      ),
  );
});
