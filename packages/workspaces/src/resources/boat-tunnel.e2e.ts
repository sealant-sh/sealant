import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import dgram from "node:dgram";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { boatExecutionTargetSchema } from "@sealant/validators";
import { CoercedNumber } from "@sealant/validators/schema";
import { Effect, Redacted, Schema } from "effect";
import { expect, it } from "vitest";

import { createDockerCommandRunner } from "../runtime/docker-runtime-adapter.js";
import {
  boatTunnelBinding,
  boatTunnelConfigDigests,
  boatTunnelCreateArgs,
  boatTunnelName,
  DockerBoatTunnel,
} from "./boat-tunnel.js";
import { CALLER_GUARD_IMAGE } from "./docker-caller-runtime.js";
import { instanceContainerName, reachNetworkName } from "./docker-resource-argv.js";
import { DockerResourceRuntime, type ResourceSubnets } from "./docker-resource-runtime.js";
import { linkedExecutor, instanceRecord, postgresSpec } from "./resource.fixture.js";

const imagePath = process.env.SEALANT_BOAT_TUNNEL_TEST_IMAGE_FILE;
const docker = async (...args: string[]) =>
  (await promisify(execFile)("docker", args, { timeout: 30_000 })).stdout.trim();
const keys = () => {
  const pair = generateKeyPairSync("x25519");
  return {
    private: pair.privateKey
      .export({ format: "der", type: "pkcs8" })
      .subarray(-32)
      .toString("base64"),
    public: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64"),
  };
};
const executionTarget = (id: string) =>
  Schema.decodeUnknownSync(boatExecutionTargetSchema)({
    deploymentId: "local-proof",
    workspaceId: `ws-${id}`,
    runId: `run-${id}`,
    runtimeInstanceId: `run-${id}`,
    launchAttemptId: id,
    sourceId: "source",
    sandboxId: "bx_23456789",
    diskLineage: id,
    bootId: randomUUID(),
    manifestDigest: "a".repeat(64),
  });
const freePort = async () => {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "0.0.0.0", resolve));
  const port = socket.address().port;
  await new Promise<void>((resolve) => socket.close(resolve));
  return port;
};
const command = async (container: string, script: string, input: unknown) => {
  const child = spawn("docker", ["exec", "-i", container, "python3", "-c", script], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const finished = new Promise<number | null>((resolve, reject) => {
    child.once("exit", resolve);
    child.once("error", reject);
  });
  child.stdin.end(JSON.stringify(input));
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    if ((await finished) !== 0) throw new Error(`Owned peer command failed: ${stderr.slice(-500)}`);
    return Schema.decodeUnknownSync(Schema.Struct({ result: Schema.optional(Schema.String) }))(
      JSON.parse(stdout),
    );
  } finally {
    clearTimeout(timer);
  }
};
const connectPeer = `
import json,os,subprocess,sys
c=json.load(sys.stdin)
def run(*args): subprocess.run(args,check=True,capture_output=True,timeout=3)
fd=os.memfd_create('test-key');os.write(fd,(c['private']+'\\n').encode());os.lseek(fd,0,0)
if os.path.exists('/sys/class/net/wg0'): run('ip','link','del','wg0')
run('ip','link','add','wg0','type','wireguard')
subprocess.run(['wg','set','wg0','private-key','/proc/self/fd/'+str(fd),'peer',c['public'],'endpoint',c['endpoint'],'allowed-ips','0.0.0.0/0','persistent-keepalive','1'],pass_fds=[fd],check=True,capture_output=True,timeout=3)
os.close(fd)
run('ip','addr','add','100.127.255.254/30','dev','wg0')
run('ip','link','set','wg0','mtu','1380','up')
for subnet in c['routes']: run('ip','route','replace',subnet,'dev','wg0')
print('{}')
`;
const query = `
import json,socket,struct,sys
c=json.load(sys.stdin)
if c['kind']=='tcp':
 try:
  with socket.create_connection((c['host'],c['port']),timeout=1) as s: result=s.recv(256).decode().strip()
 except OSError: result='denied'
else:
 q=struct.pack('!HHHHHH',123,0x100,1,0,0,0)+b''.join(bytes([len(x)])+x.encode() for x in c['host'].split('.'))+b'\\0'+struct.pack('!HH',1,1)
 try:
  kind=socket.SOCK_DGRAM if c['kind']=='dns-udp' else socket.SOCK_STREAM
  with socket.socket(socket.AF_INET,kind) as s:
   s.settimeout(1);s.connect(('100.127.255.253',53));s.sendall(q if kind==socket.SOCK_DGRAM else struct.pack('!H',len(q))+q)
   if kind==socket.SOCK_DGRAM: data=s.recv(4096)
   else:
    size=struct.unpack('!H',s.recv(2))[0];data=b''
    while len(data)<size:
     part=s.recv(size-len(data))
     if not part: raise OSError()
     data+=part
   result=socket.inet_ntoa(data[-4:]) if struct.unpack('!H',data[6:8])[0]>0 else 'missing'
 except OSError: result='denied'
print(json.dumps({'result':result}))
`;
const startHostService = `
import json,socket,subprocess
s=socket.socket();s.bind(('0.0.0.0',0));s.listen()
script="import socket; s=socket.socket(fileno="+str(s.fileno())+");\\nwhile True:\\n c,_=s.accept(); c.sendall(b'host-service\\\\n'); c.close()"
subprocess.Popen(['python3','-c',script],pass_fds=[s.fileno()],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
print(json.dumps({'result':str(s.getsockname()[1])}))
`;

it("one WireGuard peer reaches only its linked resources and DNS, with replay and exact cleanup", async () => {
  if (imagePath === undefined)
    throw new Error("Build boat-tunnel/Dockerfile and set SEALANT_BOAT_TUNNEL_TEST_IMAGE_FILE");
  const image = (await readFile(imagePath, "utf8")).trim();
  const networks = new Map<string, string>();
  const containers = new Set<string>();
  const subnetByte = Math.floor(Math.random() * 200) + 10;
  let index = 0;
  const subnets: ResourceSubnets = {
    allocate: async ({ name, kind }) => {
      let held = networks.get(name);
      if (held === undefined) {
        held = `10.${subnetByte}.${index++}.${kind === "reach" ? "32/27" : "16/28"}`;
        networks.set(name, held);
      }
      return held;
    },
    release: async () => {},
  };
  const resources = new DockerResourceRuntime({ subnets });
  // The peers here are containers on the gateway's own bridge, standing in for the worker's
  // carrier: they reach the port on that bridge's address, known only once the gateway exists.
  const runtime = new DockerBoatTunnel({
    gatewayImage: image,
    subnets,
    resources,
    publishHost: "0.0.0.0",
  });
  const first = executionTarget(randomUUID());
  const second = executionTarget(randomUUID());
  const link = {
    ...linkedExecutor("fixture", "tree", undefined, { db: "project" }),
    workspaceId: first.workspaceId,
  };
  const project = instanceRecord({
    uuid: randomUUID(),
    spec: postgresSpec({
      alias: "db",
      volumes: [],
      env: {},
      image: CALLER_GUARD_IMAGE,
      command: [
        "python3",
        "-c",
        "import signal,socket,sys; signal.signal(signal.SIGTERM,lambda *_:sys.exit(0)); s=socket.socket(); s.bind(('0.0.0.0',31000)); s.listen();\nwhile True:\n c,_=s.accept(); c.sendall(b'project\\n'); c.close()",
      ],
      ready: { kind: "exec", argv: ["true"], user: null },
      limits: { cpuMillicores: 500, memoryBytes: 134217728 },
    }),
  });
  const other = instanceRecord({
    spec: project.spec,
    uuid: randomUUID(),
    resourceDomainId: "rdm:22222222-2222-4333-8444-555555555555",
  });
  const tree = instanceRecord({
    uuid: randomUUID(),
    spec: postgresSpec({
      ...project.spec,
      worktreeKey: link.worktreeKey,
      command: project.spec.command?.map((part) => part.replace("b'project", "b'worktree")),
    }),
  });
  const own = keys();
  const peer = keys();
  const otherPeer = keys();
  const input = {
    target: first,
    privateKey: Redacted.make(own.private),
    peerKey: peer.public,
    listenPort: await freePort(),
    link,
    instances: [project, other, tree],
  };
  let complete = false;
  try {
    const preflight = `${boatTunnelName(first)}-preflight`;
    containers.add(preflight);
    try {
      await docker(
        "run",
        "--rm",
        "--name",
        preflight,
        "--network",
        "none",
        "--cap-drop",
        "ALL",
        "--cap-add",
        "NET_ADMIN",
        "--entrypoint",
        "ip",
        image,
        "link",
        "add",
        "wg0",
        "type",
        "wireguard",
      );
    } catch (cause) {
      throw new Error("Boat tunnel proof requires kernel WireGuard and Docker NET_ADMIN support", {
        cause,
      });
    }
    for (const instance of [project, other, tree]) {
      containers.add(instanceContainerName(instance.id));
      const ready = await resources.up(instance, []);
      expect(ready.state).toMatchObject({ kind: "running" });
    }
    const empty = await Effect.runPromise(
      runtime.ensure({ ...input, link: undefined, instances: [] }),
    );
    // A person's Stop is authoritative even while launching a new remote workspace.
    await resources.stop(project);
    await expect(Effect.runPromise(runtime.ensure(input))).rejects.toThrow(
      /ownership-conflict|gateway-unavailable/,
    );
    const stoppedProject = { ...project, desired: "stopped" as const };
    expect(
      await Effect.runPromise(
        runtime.ensure({
          ...input,
          instances: [stoppedProject, other, tree],
        }),
      ),
    ).toEqual(empty);
    expect((await resources.up(project, [])).state.kind).toBe("running");
    const endpoint = await Effect.runPromise(runtime.ensure(input));
    expect(endpoint.containerId).toBe(empty.containerId);
    expect(endpoint.receipt).not.toBe(empty.receipt);
    expect(endpoint.peerHandshake).toBe("unverified");
    const released: string[] = [];
    const nativeRunner = createDockerCommandRunner("/var/run/docker.sock");
    const reserved = boatTunnelName(executionTarget(randomUUID()));
    const ordinary = new DockerResourceRuntime({
      subnets: {
        ...subnets,
        release: async (name) => {
          released.push(name);
        },
      },
      commandRunner: async (binary, args, options) => {
        const result = await nativeRunner(binary, args, options);
        // The shared daemon may hold unrelated workspaces. This proof inventories only its own reach network.
        if (args[0] === "network" && args[1] === "ls")
          return {
            ...result,
            stdout: result.stdout
              .split("\n")
              .filter((name) => name === reachNetworkName(endpoint.container))
              .join("\n"),
          };
        return result;
      },
    });
    await ordinary.converge({
      desired: [],
      liveExecutors: [],
      knownExecutors: [endpoint.container, reserved],
    });
    expect(released).toEqual([]);
    const replay = await Effect.runPromise(runtime.ensure(input));
    expect(replay).toEqual(endpoint);
    await expect(
      Effect.runPromise(runtime.ensure({ ...input, peerKey: otherPeer.public })),
    ).rejects.toThrow("ownership-conflict");
    await expect(
      Effect.runPromise(runtime.ensure({ ...input, target: { ...first, bootId: randomUUID() } })),
    ).rejects.toThrow("ownership-conflict");
    const otherInput = {
      ...input,
      target: second,
      privateKey: Redacted.make(keys().private),
      peerKey: otherPeer.public,
      listenPort: await freePort(),
      link: { ...link, workspaceId: second.workspaceId, resourceDomainId: other.resourceDomainId },
    };
    const endpoint2 = await Effect.runPromise(runtime.ensure(otherInput));
    const bridge = await docker(
      "network",
      "inspect",
      "--format",
      "{{(index .IPAM.Config 0).Gateway}}",
      `${endpoint.container}-egress`,
    );
    const client = `${endpoint.container}-client`;
    const wrong = `${endpoint.container}-wrong`;
    for (const name of [client, wrong]) {
      containers.add(name);
      await docker(
        "run",
        "-d",
        "--name",
        name,
        "--cap-drop",
        "ALL",
        "--cap-add",
        "NET_ADMIN",
        "--entrypoint",
        "sleep",
        image,
        "infinity",
      );
      await command(name, connectPeer, {
        private: name === client ? peer.private : otherPeer.private,
        public: own.public,
        endpoint: `${bridge}:${input.listenPort}`,
        routes: [endpoint.reachSubnet, endpoint2.reachSubnet],
      });
    }
    const resolved = await command(client, query, { kind: "dns-udp", host: "db" });
    expect(resolved.result).not.toBe("denied");
    expect(resolved.result).not.toBe("missing");
    expect((await command(client, query, { kind: "dns-tcp", host: "db" })).result).toBe(
      resolved.result,
    );
    expect(
      (await command(client, query, { kind: "tcp", host: resolved.result, port: 31000 })).result,
    ).toBe("project");
    await resources.stop(project);
    await Effect.runPromise(
      runtime.ensure({
        ...input,
        instances: [stoppedProject, other, tree],
      }),
    );
    // No cached DNS answer or old endpoint may point this session at the stopped resource.
    for (const kind of ["dns-udp", "dns-tcp"])
      expect(["missing", "denied"]).toContain(
        (await command(client, query, { kind, host: "db" })).result,
      );
    expect(
      (await command(client, query, { kind: "tcp", host: resolved.result, port: 31000 })).result,
    ).toBe("denied");
    expect((await resources.up(project, [])).state.kind).toBe("running");
    await Effect.runPromise(runtime.ensure(input));
    const otherIp = await docker(
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${reachNetworkName(endpoint2.container)}").IPAddress}}`,
      instanceContainerName(other.id),
    );
    expect((await command(client, query, { kind: "tcp", host: otherIp, port: 31000 })).result).toBe(
      "denied",
    );
    const hostIp = await docker(
      "network",
      "inspect",
      "--format",
      "{{(index .IPAM.Config 0).Gateway}}",
      reachNetworkName(endpoint.container),
    );
    const defaultBridge = await docker(
      "network",
      "inspect",
      "--format",
      "{{(index .IPAM.Config 0).Gateway}}",
      "bridge",
    );
    const hostControl = `${endpoint.container}-host-control`;
    containers.add(hostControl);
    await docker(
      "run",
      "-d",
      "--name",
      hostControl,
      "--network",
      "host",
      "--cap-drop",
      "ALL",
      "--entrypoint",
      "sleep",
      image,
      "infinity",
    );
    const hostPort = Schema.decodeUnknownSync(
      CoercedNumber.check(
        Schema.isInt(),
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(65535),
      ),
    )((await command(hostControl, startHostService, {})).result);
    expect(
      (
        await command(hostControl, query, {
          kind: "tcp",
          host: "127.0.0.1",
          port: hostPort,
        })
      ).result,
    ).toBe("host-service");
    await docker("exec", client, "ip", "route", "replace", `${defaultBridge}/32`, "dev", "wg0");
    expect(
      (await command(client, query, { kind: "tcp", host: defaultBridge, port: hostPort })).result,
    ).toBe("denied");
    expect(
      (await command(client, query, { kind: "tcp", host: hostIp, port: hostPort })).result,
    ).toBe("denied");
    expect((await command(wrong, query, { kind: "dns-udp", host: "db" })).result).toBe("denied");
    expect(
      (await command(client, query, { kind: "dns-udp", host: instanceContainerName(other.id) }))
        .result,
    ).toMatch(/^(missing|denied)$/);
    const relink = {
      ...input,
      link: {
        ...linkedExecutor("fixture", "tree", undefined, { db: "worktree" }),
        workspaceId: first.workspaceId,
      },
    };
    const changed = await Effect.runPromise(runtime.ensure(relink));
    expect(changed.containerId).toBe(endpoint.containerId);
    expect(changed.receipt).not.toBe(endpoint.receipt);
    const treeIp = (await command(client, query, { kind: "dns-udp", host: "db" })).result;
    expect(treeIp).not.toBe(resolved.result);
    expect((await command(client, query, { kind: "tcp", host: treeIp, port: 31000 })).result).toBe(
      "worktree",
    );
    expect(
      (await command(client, query, { kind: "tcp", host: resolved.result, port: 31000 })).result,
    ).toBe("denied");
    await docker("restart", endpoint.container);
    const restarted = await Effect.runPromise(runtime.ensure(relink));
    expect(restarted.containerId).toBe(changed.containerId);
    expect(restarted.gatewayEpoch).not.toBe(changed.gatewayEpoch);
    expect(restarted.receipt).not.toBe(changed.receipt);
    await command(client, connectPeer, {
      private: peer.private,
      public: own.public,
      endpoint: `${bridge}:${input.listenPort}`,
      routes: [endpoint.reachSubnet, endpoint2.reachSubnet],
    });
    expect((await command(client, query, { kind: "tcp", host: treeIp, port: 31000 })).result).toBe(
      "worktree",
    );
    await docker("network", "connect", `${endpoint2.container}-egress`, endpoint.container);
    await expect(Effect.runPromise(runtime.ensure(relink))).rejects.toThrow("ownership-conflict");
    await docker("network", "disconnect", `${endpoint2.container}-egress`, endpoint.container);
    await docker("update", "--memory", "268435456", endpoint.container);
    await expect(Effect.runPromise(runtime.ensure(relink))).rejects.toThrow("ownership-conflict");
    await docker("update", "--memory", "134217728", endpoint.container);
    await docker("exec", endpoint.container, "iptables", "-I", "FORWARD", "1", "-j", "ACCEPT");
    await expect(Effect.runPromise(runtime.ensure(relink))).rejects.toThrow("gateway-unavailable");
    await docker("exec", endpoint.container, "iptables", "-D", "FORWARD", "1");
    await docker("exec", endpoint.container, "iptables", "-D", "FORWARD", "1");
    await docker(
      "exec",
      endpoint.container,
      "iptables",
      "-A",
      "FORWARD",
      "-i",
      "wg0",
      "-d",
      `${hostIp}/32`,
      "-j",
      "REJECT",
    );
    await expect(Effect.runPromise(runtime.ensure(relink))).rejects.toThrow("gateway-unavailable");
    await docker("exec", endpoint.container, "iptables", "-D", "FORWARD", "4");
    await docker(
      "exec",
      endpoint.container,
      "iptables",
      "-I",
      "FORWARD",
      "1",
      "-i",
      "wg0",
      "-d",
      `${hostIp}/32`,
      "-j",
      "REJECT",
    );
    expect(await Effect.runPromise(runtime.ensure(relink))).toEqual(restarted);
    const inspection = await docker("inspect", "--format", "{{json .}}", endpoint.container);
    expect(inspection).not.toContain(own.private);
    const hostConfig = Schema.decodeUnknownSync(
      Schema.Struct({
        HostConfig: Schema.Struct({
          CapAdd: Schema.Array(Schema.String),
          CapDrop: Schema.Array(Schema.String),
          PortBindings: Schema.Record(Schema.String, Schema.Unknown),
          ReadonlyRootfs: Schema.Boolean,
          Privileged: Schema.Boolean,
        }),
      }),
    )(JSON.parse(inspection)).HostConfig;
    expect(hostConfig.CapAdd.map((value: string) => value.replace(/^CAP_/, ""))).toEqual([
      "NET_ADMIN",
    ]);
    expect(hostConfig.CapDrop).toEqual(["ALL"]);
    expect(Object.keys(hostConfig.PortBindings)).toEqual(["51820/udp"]);
    expect(hostConfig.ReadonlyRootfs).toBe(true);
    expect(hostConfig.Privileged).toBe(false);
    await Effect.runPromise(runtime.remove(first));
    expect(
      await docker("inspect", "--format", "{{.State.Running}}", instanceContainerName(project.id)),
    ).toBe("true");
    await Effect.runPromise(runtime.remove(first));
    await Effect.runPromise(runtime.remove(second));
    const reusedInput = { ...otherInput, listenPort: input.listenPort };
    const reused = await Effect.runPromise(runtime.ensure(reusedInput));
    await Effect.runPromise(runtime.remove(first));
    expect(await Effect.runPromise(runtime.ensure(reusedInput))).toEqual(reused);
    const reusedBridge = await docker(
      "network",
      "inspect",
      "--format",
      "{{(index .IPAM.Config 0).Gateway}}",
      `${reused.container}-egress`,
    );
    await command(wrong, connectPeer, {
      private: otherPeer.private,
      public: reused.publicKey,
      endpoint: `${reusedBridge}:${input.listenPort}`,
      routes: [reused.reachSubnet],
    });
    const reusedResource = (await command(wrong, query, { kind: "dns-udp", host: "db" })).result;
    expect(reusedResource).not.toBe("denied");
    expect(reusedResource).not.toBe("missing");
    expect(
      (await command(wrong, query, { kind: "tcp", host: reusedResource, port: 31000 })).result,
    ).toBe("project");
    await command(client, connectPeer, {
      private: peer.private,
      public: own.public,
      endpoint: `${reusedBridge}:${input.listenPort}`,
      routes: [reused.reachSubnet],
    });
    expect((await command(client, query, { kind: "dns-udp", host: "db" })).result).toBe("denied");
    containers.add(endpoint.container);
    await docker(
      "create",
      "--name",
      endpoint.container,
      "--entrypoint",
      "sleep",
      image,
      "infinity",
    );
    await expect(Effect.runPromise(runtime.ensure(input))).rejects.toThrow("ownership-conflict");
    await expect(Effect.runPromise(runtime.remove(first))).rejects.toThrow("ownership-conflict");
    expect(await docker("inspect", "--format", "{{.State.Status}}", endpoint.container)).toBe(
      "created",
    );
    complete = true;
  } finally {
    for (const target of complete ? [] : [first, second]) {
      const name = boatTunnelName(target);
      const logs = await promisify(execFile)("docker", ["logs", name], { timeout: 5000 }).catch(
        () => undefined,
      );
      if (logs) console.info("Owned gateway log", logs.stdout, logs.stderr);
      const rules = await docker("exec", name, "iptables", "-S").catch(() => "");
      if (rules) console.info("Owned gateway rules", rules);
    }
    for (const name of [first, second])
      await Effect.runPromise(runtime.remove(name)).catch(() => undefined);
    for (const name of containers) await docker("rm", "-f", name).catch(() => undefined);
    for (const name of networks.keys()) await docker("network", "rm", name).catch(() => undefined);
    const remaining = await docker("ps", "-a", "--format", "{{.Names}}");
    for (const name of [...containers, boatTunnelName(first), boatTunnelName(second)])
      expect(remaining.split("\n")).not.toContain(name);
    const remainingNetworks = await docker("network", "ls", "--format", "{{.Name}}");
    for (const name of networks.keys()) expect(remainingNetworks.split("\n")).not.toContain(name);
  }
});

it("waits for a late gateway DNS control answer before acknowledging configuration", async () => {
  if (imagePath === undefined) throw new Error("SEALANT_BOAT_TUNNEL_TEST_IMAGE_FILE required");
  const base = (await readFile(imagePath, "utf8")).trim();
  const context = await mkdtemp(join(tmpdir(), "boat-gateway-late-"));
  const fixtureTag = `sealant-boat-gateway-delay:${randomUUID()}`;
  let fixtureImage: string | undefined;
  const held = new Map<string, string>();
  const subnets: ResourceSubnets = {
    allocate: async ({ name, kind }) => {
      const subnet =
        held.get(name) ??
        `10.189.${Math.floor(Math.random() * 200) + 10}.${kind === "reach" ? "32/27" : "16/28"}`;
      held.set(name, subnet);
      return subnet;
    },
    release: async (name) => {
      held.delete(name);
    },
  };
  const target = executionTarget(randomUUID());
  let runtime: DockerBoatTunnel | undefined;
  try {
    const source = await readFile(new URL("../../boat-tunnel/gateway.py", import.meta.url), "utf8");
    const delayed = source.replace(
      "    child = subprocess.Popen(['dnsmasq'",
      "    time.sleep(8)\n    child = subprocess.Popen(['dnsmasq'",
    );
    if (source === delayed) throw new Error("missing real gateway serve seam");
    await writeFile(join(context, "gateway.py"), delayed);
    // Build this fixture from the production Dockerfile. Tagging the shared untagged image
    // and then removing its last tag would delete the input needed by later guest proofs.
    await writeFile(
      join(context, "Dockerfile"),
      await readFile(new URL("../../boat-tunnel/Dockerfile", import.meta.url), "utf8"),
    );
    fixtureImage = await docker("build", "--quiet", "--tag", fixtureTag, context);
    const resources = new DockerResourceRuntime({ subnets });
    runtime = new DockerBoatTunnel({
      gatewayImage: fixtureImage,
      resources,
      subnets,
      publishHost: "127.0.0.1",
    });
    const own = keys(),
      peer = keys();
    const started = Date.now();
    const result = await Effect.runPromise(
      runtime.ensure({
        target,
        privateKey: Redacted.make(own.private),
        peerKey: peer.public,
        listenPort: await freePort(),
        instances: [],
        link: undefined,
      }),
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(8000);
    expect(result).toMatchObject({
      container: boatTunnelName(target),
      peerHandshake: "unverified",
    });
    // Cleanup uses exact Docker ownership, even when the gateway no longer answers.
    await docker("stop", result.container);
    await Effect.runPromise(runtime.remove(target));
    await Effect.runPromise(runtime.remove(target));
    expect(held.size).toBe(0);
  } finally {
    if (runtime !== undefined) await Effect.runPromise(runtime.remove(target));
    if (fixtureImage !== undefined) await docker("image", "rm", "--no-prune", fixtureTag);
    await rm(context, { recursive: true, force: true });
    // CI shares this untagged immutable input with the subsequent guest network proof.
    await docker("image", "inspect", base);
  }
});

it("publishes WireGuard on the relay host only, where the worker relays the carried tunnel", async () => {
  if (imagePath === undefined) throw new Error("SEALANT_BOAT_TUNNEL_TEST_IMAGE_FILE required");
  const image = (await readFile(imagePath, "utf8")).trim();
  const held = new Map<string, string>();
  const subnets: ResourceSubnets = {
    allocate: async ({ name, kind }) => {
      const subnet =
        held.get(name) ??
        `10.190.${Math.floor(Math.random() * 200) + 10}.${kind === "reach" ? "32/27" : "16/28"}`;
      held.set(name, subnet);
      return subnet;
    },
    release: async (name) => {
      held.delete(name);
    },
  };
  const target = executionTarget(randomUUID());
  const resources = new DockerResourceRuntime({ subnets });
  const runtime = new DockerBoatTunnel({
    gatewayImage: image,
    resources,
    subnets,
    publishHost: "127.0.0.1",
  });
  const own = keys(),
    peer = keys();
  const listenPort = await freePort();
  const request = {
    target,
    privateKey: Redacted.make(own.private),
    peerKey: peer.public,
    listenPort,
    instances: [],
    link: undefined,
  };
  try {
    const result = await Effect.runPromise(runtime.ensure(request));
    const bindings = Schema.decodeUnknownSync(
      Schema.Record(
        Schema.String,
        Schema.Array(Schema.Struct({ HostIp: Schema.String, HostPort: Schema.String })),
      ),
    )(
      JSON.parse(
        await docker("inspect", "--format", "{{json .HostConfig.PortBindings}}", result.container),
      ),
    );
    // Never on a public interface: only where the worker relays the carried tunnel.
    expect(bindings).toEqual({
      "51820/udp": [{ HostIp: "127.0.0.1", HostPort: String(listenPort) }],
    });
    // A replay adopts the same gateway; nothing is recreated.
    expect(await Effect.runPromise(runtime.ensure(request))).toEqual(result);

    // A gateway as the release before this one made it on a deployment whose VMs dialled it: the
    // same container, published on every interface, labelled without a relay host. A session
    // started before the upgrade has one, and must keep it.
    await docker("rm", "-f", result.container);
    const digests = boatTunnelConfigDigests(
      {
        binding: boatTunnelBinding(target),
        publicKey: own.public,
        peerKey: peer.public,
        listenPort,
        gatewayImage: image,
      },
      "127.0.0.1",
    );
    await docker(
      ...boatTunnelCreateArgs({
        name: result.container,
        binding: boatTunnelBinding(target),
        configDigest: digests.dialled,
        egress: `${result.container}-egress`,
        publish: String(listenPort),
        gatewayImage: image,
      }),
    );
    const dialledId = await docker("inspect", "--format", "{{.Id}}", result.container);
    expect(dialledId).not.toBe(result.containerId);
    // Adopted as it is: started, configured and answered for, never refused or replaced.
    const adopted = await Effect.runPromise(runtime.ensure(request));
    expect(adopted).toMatchObject({
      container: result.container,
      containerId: dialledId,
      publicKey: own.public,
      peerKey: peer.public,
      listenPort,
      reachSubnet: result.reachSubnet,
    });
    expect(await docker("inspect", "--format", "{{.Id}}", result.container)).toBe(dialledId);
    expect(
      JSON.parse(
        await docker("inspect", "--format", "{{json .HostConfig.PortBindings}}", result.container),
      ),
    ).toEqual({ "51820/udp": [{ HostIp: "", HostPort: String(listenPort) }] });
    expect(await Effect.runPromise(runtime.ensure(request))).toEqual(adopted);
    // A gateway that is neither (another port's label, say) is still refused, and left alone.
    await docker("rm", "-f", result.container);
    await docker(
      ...boatTunnelCreateArgs({
        name: result.container,
        binding: boatTunnelBinding(target),
        configDigest: "f".repeat(64),
        egress: `${result.container}-egress`,
        publish: `127.0.0.1:${String(listenPort)}`,
        gatewayImage: image,
      }),
    );
    const foreignId = await docker("inspect", "--format", "{{.Id}}", result.container);
    await expect(Effect.runPromise(runtime.ensure(request))).rejects.toThrow("ownership-conflict");
    expect(await docker("inspect", "--format", "{{.Id}}", result.container)).toBe(foreignId);
  } finally {
    await Effect.runPromise(runtime.remove(target));
    expect(held.size).toBe(0);
  }
});

const execJson = async (args: readonly string[], input?: unknown) => {
  const child = spawn("docker", [...args], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("exit", resolve);
    child.once("error", reject);
  });
  if (input !== undefined) child.stdin.end(JSON.stringify(input));
  else child.stdin.end();
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    const code = await exited;
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  } finally {
    clearTimeout(timer);
  }
};

const clientStatusSchema = Schema.Struct({
  format: Schema.Literal("sealant-resource-client-status-v1"),
  config: Schema.Struct({
    format: Schema.Literal("sealant-node-resource-tunnel-client-v1"),
    binding: Schema.String,
    keyGeneration: Schema.Finite,
    publicKey: Schema.String,
    peerKey: Schema.String,
    subnet: Schema.String,
    endpoint: Schema.String,
    resolvedEndpoint: Schema.String,
    keepaliveSeconds: Schema.Finite,
    aliases: Schema.Array(Schema.String),
  }),
  gateway: Schema.Literal("100.127.255.253"),
  client: Schema.Literal("100.127.255.254"),
  localIp: Schema.String,
  dns: Schema.Literal("udp-and-tcp"),
  peerHandshake: Schema.Literals(["verified", "unverified"]),
  latestHandshakeEpoch: Schema.Finite,
  latestHandshakeAgeSeconds: Schema.NullOr(Schema.Finite),
});
type ClientStatus = typeof clientStatusSchema.Type;

it("paired-node client peer routes linked /27 resources and split DNS over relayed WireGuard, survives key rotation and alias reload, and tears down cleanly", async () => {
  if (imagePath === undefined) throw new Error("SEALANT_BOAT_TUNNEL_TEST_IMAGE_FILE required");
  const image = (await readFile(imagePath, "utf8")).trim();
  const networks = new Map<string, string>();
  const containers = new Set<string>();
  const extraNetworks = new Set<string>();
  const subnetByte = Math.floor(Math.random() * 180) + 20;
  let index = 0;
  const subnets: ResourceSubnets = {
    allocate: async ({ name, kind }) => {
      let held = networks.get(name);
      if (held === undefined) {
        held = `10.${subnetByte}.${index++}.${kind === "reach" ? "32/27" : "16/28"}`;
        networks.set(name, held);
      }
      return held;
    },
    release: async (name) => {
      networks.delete(name);
    },
  };
  const resources = new DockerResourceRuntime({ subnets });
  const runtime = new DockerBoatTunnel({
    gatewayImage: image,
    resources,
    subnets,
    publishHost: "127.0.0.1",
  });
  const target = executionTarget(randomUUID());
  const db = instanceRecord({
    uuid: randomUUID(),
    spec: postgresSpec({
      alias: "db",
      volumes: [],
      env: {},
      image: CALLER_GUARD_IMAGE,
      command: [
        "python3",
        "-c",
        "import signal,socket,sys,threading; signal.signal(signal.SIGTERM,lambda *_:sys.exit(0));\ndef handle(c):\n try:\n  c.sendall(b'db-ok\\n')\n  while True:\n   data=c.recv(128)\n   if not data: break\n   c.sendall(b'echo:'+data)\n finally: c.close()\ns=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind(('0.0.0.0',31000)); s.listen();\nwhile True:\n c,_=s.accept(); threading.Thread(target=handle,args=(c,),daemon=True).start()",
      ],
      ready: { kind: "exec", argv: ["true"], user: null },
      limits: { cpuMillicores: 500, memoryBytes: 134217728 },
    }),
  });
  const cache = instanceRecord({
    uuid: randomUUID(),
    spec: postgresSpec({
      alias: "cache",
      volumes: [],
      env: {},
      image: CALLER_GUARD_IMAGE,
      command: [
        "python3",
        "-c",
        "import signal,socket,sys; signal.signal(signal.SIGTERM,lambda *_:sys.exit(0)); s=socket.socket(); s.bind(('0.0.0.0',31001)); s.listen();\nwhile True:\n c,_=s.accept(); c.sendall(b'cache-ok\\n'); c.close()",
      ],
      ready: { kind: "exec", argv: ["true"], user: null },
      limits: { cpuMillicores: 500, memoryBytes: 134217728 },
    }),
  });
  const other = instanceRecord({
    uuid: randomUUID(),
    resourceDomainId: "rdm:33333333-3333-4333-8444-555555555555",
    spec: db.spec,
  });
  const linkDbOnly = {
    ...linkedExecutor("fixture", "tree", undefined, { db: "project" }),
    workspaceId: target.workspaceId,
  };
  const linkDbAndCache = {
    ...linkedExecutor("fixture", "tree", undefined, { db: "project", cache: "project" }),
    workspaceId: target.workspaceId,
  };

  const wsNet = `mend-client-proof-${randomUUID().slice(0, 12)}`;
  const clientGw = `mend-client-rtgw-${randomUUID().slice(0, 12)}`;
  const wsContainer = `mend-client-ws-${randomUUID().slice(0, 12)}`;
  const relayDir = await mkdtemp(join(tmpdir(), "sealant-client-relay-"));
  await chmod(relayDir, 0o711);
  const relaySockPath = join(relayDir, "carrier.sock");
  let relayServer: net.Server | undefined;
  let activeRelayConn: net.Socket | undefined;
  let serverBridge: dgram.Socket | undefined;
  try {
    for (const instance of [db, cache, other]) {
      containers.add(instanceContainerName(instance.id));
      expect((await resources.up(instance, [])).state.kind).toBe("running");
    }

    const own1 = keys();
    const client1 = keys();
    const listenPort = await freePort();
    const endpoint = await Effect.runPromise(
      runtime.ensure({
        target,
        privateKey: Redacted.make(own1.private),
        peerKey: client1.public,
        listenPort,
        link: linkDbOnly,
        instances: [db, cache, other],
      }),
    );

    // Local Unix-socket carrier relay mimicking mend node <-> NodeWssHub <-> ResourceTunnelCarrier.
    serverBridge = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => serverBridge!.bind(0, "127.0.0.1", resolve));
    relayServer = net.createServer((conn) => {
      activeRelayConn?.destroy();
      activeRelayConn = conn;
      let buf = Buffer.alloc(0);
      conn.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const len = buf.readUInt16BE(0);
          if (len === 0) {
            conn.destroy();
            return;
          }
          if (buf.length < 2 + len) break;
          const payload = buf.subarray(2, 2 + len);
          buf = buf.subarray(2 + len);
          serverBridge!.send(payload, listenPort, "127.0.0.1");
        }
      });
      conn.on("close", () => {
        if (activeRelayConn === conn) activeRelayConn = undefined;
      });
    });
    await new Promise<void>((resolve) => relayServer!.listen(relaySockPath, resolve));
    await chmod(relaySockPath, 0o666);
    serverBridge.on("message", (msg) => {
      if (activeRelayConn === undefined || activeRelayConn.destroyed || msg.length > 65_535) return;
      const header = Buffer.allocUnsafe(2);
      header.writeUInt16BE(msg.length, 0);
      activeRelayConn.write(Buffer.concat([header, msg]));
    });

    const wsSubnet = `10.${subnetByte}.240.0/24`;
    const wsGateway = `10.${subnetByte}.240.1`;
    extraNetworks.add(wsNet);
    await docker(
      "network",
      "create",
      "--driver",
      "bridge",
      "--subnet",
      wsSubnet,
      "--gateway",
      wsGateway,
      wsNet,
    );

    // Boot hardened PC-side client WireGuard gateway sidecar (zero --publish flags).
    containers.add(clientGw);
    await docker(
      "run",
      "-d",
      "--name",
      clientGw,
      "--network",
      wsNet,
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
      "-v",
      `${relayDir}:/run/sealant-relay`,
      image,
    );
    const clientGwIp = await docker(
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${wsNet}").IPAddress}}`,
      clientGw,
    );

    const clientBinding = "c".repeat(64);
    const configureClient = async (payload: unknown) =>
      execJson(
        [
          "exec",
          "-i",
          clientGw,
          "python3",
          "-I",
          "-B",
          "/usr/local/lib/sealant/gateway.py",
          "configure",
        ],
        payload,
      );
    const pollClientStatus = async (predicate: (parsed: ClientStatus) => boolean) => {
      const deadline = Date.now() + 10_000;
      let last = "";
      while (Date.now() < deadline) {
        const res = await execJson([
          "exec",
          clientGw,
          "python3",
          "-I",
          "-B",
          "/usr/local/lib/sealant/gateway.py",
          "status",
        ]);
        last = res.stdout;
        if (res.code === 0) {
          const parsed = Schema.decodeUnknownSync(clientStatusSchema)(JSON.parse(res.stdout));
          if (predicate(parsed)) return parsed;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`Timed out waiting for client gateway status (last=${last})`);
    };

    const config1 = {
      format: "sealant-node-resource-tunnel-client-v1",
      binding: clientBinding,
      keyGeneration: 1,
      privateKey: client1.private,
      publicKey: client1.public,
      peerKey: own1.public,
      subnet: endpoint.reachSubnet,
      endpoint: "unix:/run/sealant-relay/carrier.sock",
      keepaliveSeconds: 1,
      aliases: ["db"],
    };
    const cfg1Res = await configureClient(config1);
    expect(cfg1Res.code, cfg1Res.stderr).toBe(0);
    expect(JSON.parse(cfg1Res.stdout)).toEqual({ configured: true });

    const status1 = await pollClientStatus(
      (parsed) => parsed.format === "sealant-resource-client-status-v1",
    );
    expect(status1).toMatchObject({
      format: "sealant-resource-client-status-v1",
      gateway: "100.127.255.253",
      client: "100.127.255.254",
      localIp: clientGwIp,
      dns: "udp-and-tcp",
    });
    expect(JSON.stringify(status1)).not.toContain(client1.private);

    // Boot unprivileged workspace container (ZERO CAP_NET_ADMIN) on wsNet using clientGw as DNS.
    containers.add(wsContainer);
    await docker(
      "run",
      "-d",
      "--name",
      wsContainer,
      "--network",
      wsNet,
      "--dns",
      clientGwIp,
      "--cap-drop",
      "ALL",
      CALLER_GUARD_IMAGE,
      "sleep",
      "300",
    );

    // Install ONLY the two narrow routes (/27 + 100.127.255.253/32) via the short-lived route helper.
    const routeRes = await execJson(
      [
        "run",
        "--rm",
        "-i",
        "--network",
        `container:${wsContainer}`,
        "--cap-drop",
        "ALL",
        "--cap-add",
        "NET_ADMIN",
        "--read-only",
        "--security-opt",
        "no-new-privileges:true",
        image,
        "route",
      ],
      {
        format: "sealant-node-workspace-route-v1",
        gateway: clientGwIp,
        subnet: endpoint.reachSubnet,
      },
    );
    expect(routeRes.code, routeRes.stderr).toBe(0);
    expect(JSON.parse(routeRes.stdout)).toEqual({
      routed: true,
      gateway: clientGwIp,
      subnet: endpoint.reachSubnet,
      dns: "100.127.255.253/32",
    });

    // Probe from inside the unprivileged workspace container: DNS + TCP over WireGuard!
    const resolveAndConnect = `
import json,socket,sys
c=json.load(sys.stdin)
out={}
try:
  ip=socket.gethostbyname(c['host'])
  out['ip']=ip
  with socket.create_connection((ip,c['port']),timeout=3) as s:
    out['data']=s.recv(128).decode().strip()
except OSError as e:
  out['error']=type(e).__name__
print(json.dumps(out))
`;
    // Readiness is the peer handshake, not the configure acknowledgement: WireGuard's first
    // initiation can be lost before the relay carries it, and the next comes 5 s later, past the
    // client DNS forwarder's 2 s upstream timeout. Wait for it, as a caller must, before using the
    // tunnel. Confirm the handshake and its container-local age are observed on the client peer.
    const verifiedStatus = await pollClientStatus((parsed) => parsed.peerHandshake === "verified");
    expect(verifiedStatus.latestHandshakeEpoch).toBeGreaterThan(0);
    expect(verifiedStatus.latestHandshakeAgeSeconds).not.toBeNull();
    expect(verifiedStatus.latestHandshakeAgeSeconds!).toBeGreaterThanOrEqual(0);

    const dbProbe1 = await execJson(
      ["exec", "-i", wsContainer, "python3", "-c", resolveAndConnect],
      { host: "db", port: 31000 },
    );
    expect(dbProbe1.code).toBe(0);
    expect(JSON.parse(dbProbe1.stdout)).toMatchObject({ data: "db-ok" });

    // Exact-QNAME split DNS proof: server dnsmasq uses suffix matching on sealant.gateway.invalid,
    // so sub.sealant.gateway.invalid would resolve to 100.127.255.253 if client ever forwarded it.
    const resolveOnly = `
import json,socket,sys
c=json.load(sys.stdin)
try:
  print(json.dumps({'ip':socket.gethostbyname(c['host'])}))
except OSError as e:
  print(json.dumps({'error':type(e).__name__}))
`;
    const exactGwDns = await execJson(["exec", "-i", wsContainer, "python3", "-c", resolveOnly], {
      host: "sealant.gateway.invalid",
    });
    expect(JSON.parse(exactGwDns.stdout)).toEqual({ ip: "100.127.255.253" });

    const subGwDns = await execJson(["exec", "-i", wsContainer, "python3", "-c", resolveOnly], {
      host: "sub.sealant.gateway.invalid",
    });
    expect(JSON.parse(subGwDns.stdout)).toHaveProperty("error");

    const subAliasDns = await execJson(["exec", "-i", wsContainer, "python3", "-c", resolveOnly], {
      host: "sub.db",
    });
    expect(JSON.parse(subAliasDns.stdout)).toHaveProperty("error");

    // Replaying the exact same public config with a mismatched privateKey must fail before fast-path.
    const wrongPrivReplay = await configureClient({
      ...config1,
      privateKey: keys().private,
    });
    expect(wrongPrivReplay.code).not.toBe(0);
    expect(JSON.parse(wrongPrivReplay.stdout)).toEqual({
      error: "resource-gateway-unavailable",
      reason: "key-binding-conflict",
    });

    // Guard route and teardown against initialized gateways (client and Boat server).
    const routeOnClient = await execJson(
      ["exec", "-i", clientGw, "python3", "-I", "-B", "/usr/local/lib/sealant/gateway.py", "route"],
      {
        format: "sealant-node-workspace-route-v1",
        gateway: clientGwIp,
        subnet: endpoint.reachSubnet,
      },
    );
    expect(routeOnClient.code).not.toBe(0);
    expect(JSON.parse(routeOnClient.stdout)).toEqual({
      error: "resource-gateway-unavailable",
      reason: "gateway-binding-conflict",
    });

    const teardownOnServer = await execJson([
      "exec",
      endpoint.container,
      "python3",
      "-I",
      "-B",
      "/usr/local/lib/sealant/gateway.py",
      "teardown",
    ]);
    expect(teardownOnServer.code).not.toBe(0);
    expect(JSON.parse(teardownOnServer.stdout)).toEqual({
      error: "resource-gateway-unavailable",
      reason: "gateway-binding-conflict",
    });

    // Isolation checks: unlinked alias 'cache' does not resolve yet, unlinked resource IP and
    // server reach bridge IP are denied, default route is untouched, and workspace lacks NET_ADMIN.
    const cacheProbeBefore = await execJson(
      ["exec", "-i", wsContainer, "python3", "-c", resolveAndConnect],
      { host: "cache", port: 31001 },
    );
    expect(JSON.parse(cacheProbeBefore.stdout)).toHaveProperty("error");

    const otherIp = await docker(
      "inspect",
      "--format",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}",
      instanceContainerName(other.id),
    );
    const otherFirstIp = otherIp.trim().split(/\s+/)[0];
    expect(otherFirstIp).toBeTruthy();
    const otherProbe = await execJson(
      ["exec", "-i", wsContainer, "python3", "-c", resolveAndConnect],
      { host: otherFirstIp, port: 31000 },
    );
    expect(JSON.parse(otherProbe.stdout)).toHaveProperty("error");

    const reachOctets = endpoint.reachSubnet.split("/")[0]!.split(".").map(Number);
    const reachBridgeIp = `${reachOctets[0]}.${reachOctets[1]}.${reachOctets[2]}.${reachOctets[3]! + 1}`;
    const bridgeProbe = await execJson(
      ["exec", "-i", wsContainer, "python3", "-c", resolveAndConnect],
      { host: reachBridgeIp, port: 80 },
    );
    expect(JSON.parse(bridgeProbe.stdout)).toHaveProperty("error");

    const gatewayNonDnsProbe = await execJson(
      ["exec", "-i", wsContainer, "python3", "-c", resolveAndConnect],
      { host: "100.127.255.253", port: 80 },
    );
    expect(JSON.parse(gatewayNonDnsProbe.stdout)).toHaveProperty("error");

    const wsRoutes = await docker("exec", wsContainer, "ip", "-4", "route", "show");
    expect(wsRoutes).toContain(`default via ${wsGateway}`);
    expect(wsRoutes).toContain(`${endpoint.reachSubnet} via ${clientGwIp}`);
    expect(wsRoutes).toContain(`100.127.255.253 via ${clientGwIp}`);

    const netAdminAttempt = await execJson([
      "exec",
      wsContainer,
      "ip",
      "route",
      "add",
      "10.250.250.0/27",
      "via",
      clientGwIp,
    ]);
    expect(netAdminAttempt.code).not.toBe(0);

    // Changing keys without incrementing keyGeneration must be refused.
    const own2 = keys();
    const client2 = keys();
    const sameGenKeyChangeRes = await configureClient({
      ...config1,
      keyGeneration: 1,
      privateKey: client2.private,
      publicKey: client2.public,
      peerKey: own2.public,
    });
    expect(sameGenKeyChangeRes.code).not.toBe(0);
    expect(JSON.parse(sameGenKeyChangeRes.stdout)).toEqual({
      error: "resource-gateway-unavailable",
      reason: "stale-key-generation",
    });

    // Alias-only updates (add + remove) must keep wg0 and active TCP connections alive.
    await Effect.runPromise(
      runtime.ensure({
        target,
        privateKey: Redacted.make(own1.private),
        peerKey: client1.public,
        listenPort,
        link: linkDbAndCache,
        instances: [db, cache, other],
      }),
    );
    const persistentConn = spawn(
      "docker",
      [
        "exec",
        "-i",
        wsContainer,
        "python3",
        "-u",
        "-c",
        "import socket,sys\ns=socket.create_connection(('db',31000),timeout=5)\nprint(s.recv(64).decode().strip(),flush=True)\nfor line in sys.stdin:\n s.sendall(line.encode())\n print(s.recv(64).decode().strip(),flush=True)\ns.close()",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const readLineFromConn = () =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("persistent TCP read timeout")), 5000);
        const onData = (chunk: Buffer) => {
          clearTimeout(timer);
          persistentConn.stdout.off("data", onData);
          resolve(chunk.toString().trim());
        };
        persistentConn.stdout.on("data", onData);
      });
    try {
      expect(await readLineFromConn()).toBe("db-ok");
      // Alias-only add ('cache') at same keyGeneration: zero wg0 teardown.
      const addAliasRes = await configureClient({ ...config1, aliases: ["db", "cache"] });
      expect(addAliasRes.code, addAliasRes.stderr).toBe(0);
      await pollClientStatus(
        (parsed) =>
          parsed.config.keyGeneration === 1 &&
          JSON.stringify(parsed.config.aliases) === '["cache","db"]',
      );
      persistentConn.stdin.write("after-add\n");
      expect(await readLineFromConn()).toBe("echo:after-add");
      const cacheOnAliasAdd = await execJson(
        ["exec", "-i", wsContainer, "python3", "-c", resolveAndConnect],
        { host: "cache", port: 31001 },
      );
      expect(JSON.parse(cacheOnAliasAdd.stdout)).toMatchObject({ data: "cache-ok" });

      // Alias-only remove ('cache') at same keyGeneration: connection STILL alive, 'cache' stops resolving.
      const removeAliasRes = await configureClient({ ...config1, aliases: ["db"] });
      expect(removeAliasRes.code, removeAliasRes.stderr).toBe(0);
      await pollClientStatus(
        (parsed) =>
          parsed.config.keyGeneration === 1 && JSON.stringify(parsed.config.aliases) === '["db"]',
      );
      persistentConn.stdin.write("after-remove\n");
      expect(await readLineFromConn()).toBe("echo:after-remove");
      const cacheAfterRemove = await execJson(
        ["exec", "-i", wsContainer, "python3", "-c", resolveOnly],
        { host: "cache" },
      );
      expect(JSON.parse(cacheAfterRemove.stdout)).toHaveProperty("error");
    } finally {
      persistentConn.stdin.end();
      persistentConn.kill("SIGTERM");
    }

    // Live key rotation (generation 1 -> 2) + live alias reload (adding 'cache') without restarting workspace.
    const endpoint2 = await Effect.runPromise(
      runtime.ensure({
        target,
        privateKey: Redacted.make(own2.private),
        peerKey: client2.public,
        listenPort,
        link: linkDbAndCache,
        instances: [db, cache, other],
        replaceOnRekey: true,
      }),
    );
    expect(endpoint2.reachSubnet).toBe(endpoint.reachSubnet);

    const cfg2Res = await configureClient({
      ...config1,
      keyGeneration: 2,
      privateKey: client2.private,
      publicKey: client2.public,
      peerKey: own2.public,
      aliases: ["db", "cache"],
    });
    expect(cfg2Res.code, cfg2Res.stderr).toBe(0);

    // The rotated keys need a new handshake (status reads it for the new peer key) before use.
    await pollClientStatus(
      (parsed) =>
        parsed.config.keyGeneration === 2 &&
        JSON.stringify(parsed.config.aliases) === '["cache","db"]' &&
        parsed.peerHandshake === "verified",
    );

    // Replaying older keyGeneration 1 must be refused (monotonic anti-downgrade).
    const downgradeRes = await configureClient(config1);
    expect(downgradeRes.code).not.toBe(0);
    expect(JSON.parse(downgradeRes.stdout)).toEqual({
      error: "resource-gateway-unavailable",
      reason: "stale-key-generation",
    });

    // Both 'db' and newly added 'cache' work from the SAME running workspace container!
    const dbProbe2 = await execJson(
      ["exec", "-i", wsContainer, "python3", "-c", resolveAndConnect],
      { host: "db", port: 31000 },
    );
    expect(JSON.parse(dbProbe2.stdout)).toMatchObject({ data: "db-ok" });

    const cacheProbeAfter = await execJson(
      ["exec", "-i", wsContainer, "python3", "-c", resolveAndConnect],
      { host: "cache", port: 31001 },
    );
    expect(JSON.parse(cacheProbeAfter.stdout)).toMatchObject({ data: "cache-ok" });

    // Teardown cuts off tunnel connectivity immediately.
    const teardownRes = await execJson([
      "exec",
      clientGw,
      "python3",
      "-I",
      "-B",
      "/usr/local/lib/sealant/gateway.py",
      "teardown",
    ]);
    expect(teardownRes.code, teardownRes.stderr).toBe(0);
    expect(JSON.parse(teardownRes.stdout)).toEqual({ tornDown: true });

    const dbProbeAfterTeardown = await execJson(
      ["exec", "-i", wsContainer, "python3", "-c", resolveAndConnect],
      { host: "db", port: 31000 },
    );
    expect(JSON.parse(dbProbeAfterTeardown.stdout)).toHaveProperty("error");

    // Teardown also stops the gateway's serve loop, the container's PID 1, so the sidecar exits 0
    // and a `--restart on-failure` policy leaves it down. Wait for that exit: a second exec into the
    // stopping container is SIGKILLed with it (137). A repeat teardown on an owned client gateway is
    // idempotent in the gateway program itself, which test_gateway.py proves without a container.
    expect(await docker("wait", clientGw)).toBe("0");
  } finally {
    activeRelayConn?.destroy();
    relayServer?.close();
    serverBridge?.close();
    await Effect.runPromise(runtime.remove(target)).catch(() => undefined);
    for (const name of containers) await docker("rm", "-f", name).catch(() => undefined);
    for (const name of [...networks.keys(), ...extraNetworks])
      await docker("network", "rm", name).catch(() => undefined);
    await rm(relayDir, { recursive: true, force: true });
  }
});
