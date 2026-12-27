/**
 * The `sealant-vm-runner` container a host VM runs in: its jail, its mounts and the files it reads
 * before it boots the guest. One source for every caller that starts a runner (sealant's
 * `HostVmRuntimeAdapter` on a server, `mend node` on a paired computer), so the jail and the runner
 * image pin move together.
 *
 * The runner's contract is sealantd's `crates/sealant-vm-runner` (`main.rs`, `protocol.rs`), and
 * everything this module writes for it follows that code exactly:
 *
 *  - **Jail**: `--cap-drop ALL` plus exactly `NET_ADMIN`, `SETUID`, `SETGID`, `SETPCAP` (spent
 *    once by the runner before it drops to 65532), `no-new-privileges`, `/dev/kvm` and
 *    `/dev/net/tun`, a read-only root with tmpfs `/tmp` and `/run/vm`. Never `--privileged`, never
 *    the Docker socket.
 *  - **Mounts**: the one base disk `<key>.img` read-only at `/var/lib/sealant/images/<key>.img`,
 *    the container's data directory at `/var/lib/sealant/data` (`data.img`), and its control
 *    scope at `/run/sealant`, where the runner binds `control.sock`, reads the staged files and
 *    relays the guest's vsock 1025 and 1027 to the caller's `capture.sock` and `session.sock`.
 *  - **Staged files** in the control directory: `<key>.config.json` (the image's saved OCI config),
 *    `boot-env.json` for a normal boot or `recovery-env.json` for a recovery, and
 *    `executor-ca.pem` when the egress proxy gives the executor a CA.
 *  - **Network**: a normal boot joins the workspace's isolated network beside its egress proxy
 *    (`--proxy-ip`), and every guest packet goes to that proxy. A recovery has no network.
 */
import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join as joinPath } from "node:path";

import { Schema } from "effect";

import {
  hostVmBaseImageKey,
  hostVmMountArgs,
  HOST_VM_RUNNER_UID,
  type HostVmDirectory,
} from "./disk.js";
import { EGRESS_PROXY_PORTS } from "./egress-proxy.js";
import { dockerMemoryArgs, type DockerMemoryLimits } from "./memory-limits.js";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

/**
 * The `sealant-vm-runner` image a host VM runs in: sealantd's multi-arch `vm-runner-next`, pinned
 * by digest to the same build as the guest's sealantd (`buildkit-builder.ts`), since the runner and
 * `sealantd --vm` speak one boot protocol. `SEALANT_VM_RUNNER_IMAGE` replaces it.
 */
export const DEFAULT_HOST_VM_RUNNER_IMAGE =
  "ghcr.io/sealant-sh/vm-runner-next:0.22.0-next.250@sha256:91c6c28d6b9a88ed36d22583c63e99bf8b353540d454984da78803b4dd7b7c32";

/** Where the runner reads its disks and staged files (`sealant-vm-runner` defaults). */
export const HOST_VM_IMAGES_TARGET = "/var/lib/sealant/images";
export const HOST_VM_DATA_TARGET = "/var/lib/sealant/data";
export const HOST_VM_CONTROL_TARGET = "/run/sealant";
const HOST_VM_MAC_VMD_TOKEN_TARGET = "/run/sealant-vmd/token";
/**
 * Docker can attach the two networks in either order. The runner restricts traffic by interface
 * name, so the Mac link gets its own name outside Docker's automatic ethN range.
 */
export const HOST_VM_MAC_VMD_LINK_INTERFACE = "vmd0";

/** The runner's own default; how long the guest has to power off after SIGTERM. */
export const DEFAULT_HOST_VM_SHUTDOWN_GRACE_SECONDS = 20;
/** `docker stop -t`: past the grace by enough for the VMM's exit and the runner's own. */
export const DEFAULT_HOST_VM_STOP_TIMEOUT_SECONDS = 35;
/** What the VMM and the runner take beside the guest's memory (§4.2; calibrated in Milestone 1). */
export const HOST_VM_CONTAINER_OVERHEAD_BYTES = 512 * MiB;
/** A guest's memory when the install sets no workspace limit (`none`). */
const DEFAULT_GUEST_BYTES = 4 * GiB;
/** The guest `dockerd`'s share when the install sets no Docker service limit (`none`). */
const DEFAULT_GUEST_DOCKER_BYTES = 2 * GiB;
/** A guest's vCPUs unless the caller says otherwise. */
export const DEFAULT_HOST_VM_VCPUS = 2;

/** Labels on every runner container. Base-image GC reads the digest one. */
export const HOST_VM_LABEL = "sealant.host-vm";
export const HOST_VM_BASE_IMAGE_LABEL = "sealant.host-vm.base-image";
export const HOST_VM_MODE_LABEL = "sealant.host-vm.mode";

/** The guest `dockerd`'s socket (sealantd `vm/env.rs` `GUEST_DOCKER_HOST`). */
export const HOST_VM_GUEST_DOCKER_HOST = "unix:///var/run/docker.sock";

/** The runner's staged launch file for each boot mode (`protocol.rs` `StagedFiles::new`). */
export const HOST_VM_LAUNCH_FILE = {
  normal: "boot-env.json",
  recover: "recovery-env.json",
} as const;
/** The executor CA the guest trusts its proxy's inspecting hosts through. */
export const HOST_VM_EXECUTOR_CA_FILE = "executor-ca.pem";

export type HostVmBootMode = keyof typeof HOST_VM_LAUNCH_FILE;

/**
 * The daemon's trace and Sentry project, which the runner hands the guest (sealantd #250) and
 * reports its own launch span to.
 */
export interface HostVmDaemonTelemetry {
  readonly traceparent?: string | undefined;
  readonly tracestate?: string | undefined;
  readonly sentryDsn?: string | undefined;
  readonly environment?: string | undefined;
  readonly release?: string | undefined;
}

/**
 * A staged launch file (`protocol.rs` `StagedLaunch`): camelCase, `mode` naming the boot it is for
 * (the runner refuses a file staged for the other mode).
 */
export interface HostVmStagedLaunch {
  readonly mode: HostVmBootMode;
  readonly bootEnv: Readonly<Record<string, string>>;
  readonly secretEnv: Readonly<Record<string, string>>;
  readonly dockerd: boolean;
  readonly dotfilesArchive?: { readonly files: Readonly<Record<string, string>> };
  readonly telemetry?: HostVmDaemonTelemetry;
}

/** What of a staged launch file a recovery reads back (`readHostVmRecoveryTemplate`). */
const stagedLaunchSchema = Schema.Struct({
  mode: Schema.Literals(["normal", "recover"]),
  bootEnv: Schema.Record(Schema.String, Schema.String),
  secretEnv: Schema.Record(Schema.String, Schema.String),
  dockerd: Schema.Boolean,
});

// ─── mac-vmd (Apple Silicon) ────────────────────────────────────────────────

const macVmdHealthSchema = Schema.Struct({
  protocolVersion: Schema.Int,
  version: Schema.String,
  instanceNonce: Schema.String,
  hostIps: Schema.Struct({
    ipv4: Schema.Array(Schema.String),
    ipv6: Schema.Array(Schema.String),
  }),
  memoryBytes: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  availableMemoryBytes: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  memoryPressure: Schema.Literals(["normal", "warning", "critical"]),
  diskAvailableImportantBytes: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  workersRunning: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

/** Health snapshot returned by macOS `sealant-vmd`'s `GET /v1/health`. */
export type HostVmMacVmdHealth = typeof macVmdHealthSchema.Type;

/** Configuration for `--vmm-backend mac-vmd` (native Apple Silicon `Virtualization.framework`). */
export interface HostVmMacVmdOptions {
  /** Hostname inside Docker for `sealant-vmd` (default `host.docker.internal`). */
  readonly host: string;
  /** Loopback port `sealant-vmd` listens on. */
  readonly port: number;
  /** Path to `vmd-token` readable by this worker container (for `GET /v1/health` auth). */
  readonly tokenPath: string;
  /** Host path to `vmd-token` bind-mounted read-only into `sealant-vm-runner`. */
  readonly tokenHostPath: string;
  /** Dedicated `enable_icc=false` Docker bridge giving `sealant-vm-runner` a route to `sealant-vmd`. */
  readonly vmdLinkNetwork: string;
  /** Optional guest `eth0` / `tap0` MTU override (defaults to `65520` on mac-vmd). */
  readonly mtu?: number;
  /** Test seam: fetches `GET /v1/health` from `sealant-vmd`. */
  readonly probeHealth?: () => Promise<HostVmMacVmdHealth>;
}

const codedError = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });

/** Fetches and validates `GET /v1/health` from macOS `sealant-vmd`. */
export const probeMacVmdHealth = async (options: {
  readonly host: string;
  readonly port: number;
  readonly tokenPath: string;
}): Promise<HostVmMacVmdHealth> => {
  const token = (await readFile(options.tokenPath, "utf8")).trim();
  const url = `http://${options.host}:${String(options.port)}/v1/health`;
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Host: `${options.host}:${String(options.port)}`,
    },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) {
    throw codedError(
      "adapter-unavailable",
      `macOS sealant-vmd health check failed at ${url} (HTTP ${String(response.status)}).`,
    );
  }
  return Schema.decodeUnknownSync(macVmdHealthSchema)(await response.json());
};

// ─── egress ─────────────────────────────────────────────────────────────────

/** What a runner's own firewall lets out, fixed at `docker run` (`hostVmEgressFlags`). */
export interface HostVmRunnerEgress {
  readonly mode: "standard" | "restricted";
  readonly allowTcpPorts: readonly number[];
}

/** What the runner is told of its proxy. */
export interface HostVmEgressAttachment {
  /** The workspace's `--internal`, gateway-isolated network the runner joins alone with its proxy. */
  readonly network: string;
  /** `<name>-proxy`'s address on it (`--proxy-ip`). */
  readonly proxyIp: string;
  readonly egress: "standard" | "restricted";
  /** TCP ports `restricted` allows besides 80 and 443. */
  readonly allowTcpPorts: readonly number[];
}

/** What of a network policy (a spec's, or one applied later) decides a runner's firewall. */
export interface HostVmPolicyPorts {
  readonly mode: "standard" | "restricted";
  readonly allowHosts?:
    | ReadonlyArray<{ readonly host: string; readonly ports?: ReadonlyArray<number> | undefined }>
    | undefined;
  readonly allowMirrors?:
    | ReadonlyArray<{ readonly name: string; readonly port: number }>
    | undefined;
}

/**
 * Whether `policy`, applied to a running host VM, lets out something its runner's firewall does
 * not: the runner takes its mode and ports once, at `docker run`, so its proxy can take a wider
 * policy at once while the VM's packets for the new ports are still dropped before they reach
 * it. Such a policy holds from the next start. A narrower one holds now: the proxy refuses what
 * the runner still forwards. Nothing recorded (`launched` absent) is unknown, and treated as
 * wider.
 */
export const hostVmRunnerWidens = (
  launched: HostVmRunnerEgress | null | undefined,
  policy: HostVmPolicyPorts | undefined,
): boolean => {
  if (launched === null || launched === undefined) return true;
  if (launched.mode === "standard") return false;
  const next = hostVmEgressFlags(policy);
  if (next.egress === "standard") return true;
  const allowed = new Set(launched.allowTcpPorts);
  return next.allowTcpPorts.some((port) => !allowed.has(port));
};

/**
 * The runner's egress flags from the workspace's policy: `restricted` lets through 80, 443 and
 * the TCP ports its allowed hosts and mirrors name; anything else is `standard`.
 */
export const hostVmEgressFlags = (
  policy: HostVmPolicyPorts | undefined,
): Pick<HostVmEgressAttachment, "egress" | "allowTcpPorts"> => {
  if (policy?.mode !== "restricted") return { egress: "standard", allowTcpPorts: [] };
  const ports = new Set<number>();
  for (const host of policy.allowHosts ?? []) for (const port of host.ports ?? []) ports.add(port);
  for (const mirror of policy.allowMirrors ?? []) ports.add(mirror.port);
  ports.delete(80);
  ports.delete(443);
  return { egress: "restricted", allowTcpPorts: [...ports].toSorted((a, b) => a - b) };
};

// ─── sizing ─────────────────────────────────────────────────────────────────

/** The guest's memory and the container's limit, from the install's memory limits. */
export const hostVmMemory = (
  limits: DockerMemoryLimits,
  dockerService: boolean,
): { readonly guestMib: number; readonly containerBytes: number } => {
  const guestBytes =
    (limits.workspace ?? DEFAULT_GUEST_BYTES) +
    (dockerService ? (limits.service ?? DEFAULT_GUEST_DOCKER_BYTES) : 0);
  const guestMib = Math.floor(guestBytes / MiB);
  return { guestMib, containerBytes: guestMib * MiB + HOST_VM_CONTAINER_OVERHEAD_BYTES };
};

// ─── the runner container ───────────────────────────────────────────────────

/** Where a host's runners keep their disks and control scopes, and how each one is sized. */
export interface HostVmRunnerConfig {
  /** The runner image; `DEFAULT_HOST_VM_RUNNER_IMAGE` unless the deployment names its own. */
  readonly image: string;
  /** `HostVmStorage.imagesDir`: base disks, `<key>.img`. */
  readonly imagesDir: HostVmDirectory;
  /** `HostVmStorage.dataDir`: one directory per runner, holding `data.img`. */
  readonly dataDir: HostVmDirectory;
  /** `HostVmStorage.controlDir`: one control scope per runner, mounted at `/run/sealant`. */
  readonly controlDir: HostVmDirectory;
  readonly vcpus: number;
  readonly shutdownGraceSeconds: number;
  /** `docker stop -t`; must be longer than `shutdownGraceSeconds`. */
  readonly stopTimeoutSeconds: number;
  /** `/dev/kvm`'s group, when the runner cannot read it from the device (`--kvm-gid`). */
  readonly kvmGid?: number | undefined;
  /** Present on Apple Silicon macOS hosts using `--vmm-backend mac-vmd`. */
  readonly macVmd?: HostVmMacVmdOptions | undefined;
  /** Extra labels on the container (a caller's own ownership labels). */
  readonly labels?: Readonly<Record<string, string>> | undefined;
}

/** One runner's start: its container, its scope, its boot and its disks. */
export interface HostVmRunnerStartInput {
  readonly name: string;
  readonly controlScope: string;
  readonly mode: HostVmBootMode;
  readonly baseImageDigest: string;
  readonly guestMib: number;
  readonly containerBytes: number;
  readonly runId?: string | undefined;
  readonly egress?: HostVmEgressAttachment | undefined;
  readonly telemetry?: HostVmDaemonTelemetry | undefined;
}

/**
 * Runner container `-e` flags for `sealant-vm-runner`'s own telemetry (`sealantd.vm.launch` spans
 * and Sentry errors). Only passed in normal mode when an egress proxy is attached: the runner sits
 * on `<name>-isolated` (`--internal`), so its OTLP/Sentry exports go through the workspace proxy's
 * explicit HTTP proxy (`telemetryHosts` is granted on 443 in both standard and restricted modes).
 */
const runnerTelemetryEnvArgs = (
  telemetry: HostVmDaemonTelemetry | undefined,
  egress: HostVmEgressAttachment | undefined,
): string[] => {
  if (egress === undefined || telemetry?.sentryDsn === undefined) return [];
  const proxyUrl = `http://${egress.proxyIp}:${String(EGRESS_PROXY_PORTS.httpProxy)}`;
  return [
    "-e",
    `SENTRY_DSN=${telemetry.sentryDsn}`,
    ...(telemetry.environment === undefined
      ? []
      : ["-e", `SENTRY_ENVIRONMENT=${telemetry.environment}`]),
    ...(telemetry.release === undefined ? [] : ["-e", `SENTRY_RELEASE=${telemetry.release}`]),
    "-e",
    `HTTP_PROXY=${proxyUrl}`,
    "-e",
    `HTTPS_PROXY=${proxyUrl}`,
  ];
};

const egressArgs = (egress: HostVmEgressAttachment | undefined): string[] =>
  egress === undefined
    ? []
    : [
        "--proxy-ip",
        egress.proxyIp,
        "--egress",
        egress.egress,
        ...egress.allowTcpPorts.flatMap((port) => ["--allow-tcp-port", String(port)]),
      ];

/**
 * The `docker run -d` (Linux KVM) or `docker create` (macOS `mac-vmd`) argv of a runner
 * container. On macOS a normal boot is then joined to the Mac link
 * (`HOST_VM_MAC_VMD_LINK_INTERFACE`) and started: `hostVmRunnerStartCommands` says how.
 */
export const hostVmRunnerArgv = (
  config: HostVmRunnerConfig,
  input: HostVmRunnerStartInput,
): string[] => {
  const key = hostVmBaseImageKey(input.baseImageDigest);
  const tmpfs = `rw,nosuid,nodev,noexec,uid=${String(HOST_VM_RUNNER_UID)},gid=${String(HOST_VM_RUNNER_UID)}`;
  const telemetryEnv = runnerTelemetryEnvArgs(input.telemetry, input.egress);
  const labels = [
    "--label",
    `${HOST_VM_LABEL}=1`,
    "--label",
    `${HOST_VM_BASE_IMAGE_LABEL}=${input.baseImageDigest}`,
    "--label",
    `${HOST_VM_MODE_LABEL}=${input.mode}`,
    ...(input.runId === undefined ? [] : ["--label", `sealant.run=${input.runId}`]),
    ...Object.entries(config.labels ?? {}).flatMap(([label, value]) => [
      "--label",
      `${label}=${value}`,
    ]),
  ];
  const jail = [
    "--stop-timeout",
    String(config.stopTimeoutSeconds),
    "--cap-drop",
    "ALL",
    "--cap-add",
    "NET_ADMIN",
    "--cap-add",
    "SETUID",
    "--cap-add",
    "SETGID",
    "--cap-add",
    "SETPCAP",
    "--security-opt",
    "no-new-privileges:true",
  ];
  const macVmd = config.macVmd;
  if (macVmd !== undefined) {
    const vmdIface = input.mode === "normal" ? HOST_VM_MAC_VMD_LINK_INTERFACE : "eth0";
    return [
      "create",
      "--name",
      input.name,
      ...labels,
      ...jail,
      "--device",
      "/dev/net/tun:/dev/net/tun",
      "--read-only",
      "--tmpfs",
      `/tmp:${tmpfs}`,
      "--tmpfs",
      `/run/vm:${tmpfs}`,
      "--pids-limit",
      "256",
      "--cpus",
      String(config.vcpus),
      // The guest's RAM lives on macOS inside sealant-vz-worker, not inside the Docker VM;
      // cap only the runner's own overhead here.
      ...dockerMemoryArgs(HOST_VM_CONTAINER_OVERHEAD_BYTES),
      // Normal mode adds the Mac link before start. Recovery has only the Mac link (eth0).
      "--network",
      input.egress?.network ?? macVmd.vmdLinkNetwork,
      ...telemetryEnv,
      "--mount",
      `type=bind,source=${macVmd.tokenHostPath},target=${HOST_VM_MAC_VMD_TOKEN_TARGET},readonly`,
      ...hostVmMountArgs(config.controlDir, input.controlScope, HOST_VM_CONTROL_TARGET, false),
      config.image,
      "--vmm-backend",
      "mac-vmd",
      "--vmd-host",
      macVmd.host,
      "--vmd-port",
      String(macVmd.port),
      "--vmd-token-file",
      HOST_VM_MAC_VMD_TOKEN_TARGET,
      "--vmd-interface",
      vmdIface,
      "--vm-name",
      input.name,
      ...(macVmd.mtu === undefined ? [] : ["--mtu", String(macVmd.mtu)]),
      "--mode",
      input.mode,
      "--image-digest",
      key,
      "--vcpus",
      String(config.vcpus),
      "--memory-mib",
      String(input.guestMib),
      "--shutdown-grace-secs",
      String(config.shutdownGraceSeconds),
      ...egressArgs(input.egress),
    ];
  }
  return [
    "run",
    "-d",
    "--name",
    input.name,
    ...labels,
    ...jail,
    "--device",
    "/dev/kvm:/dev/kvm",
    "--device",
    "/dev/net/tun:/dev/net/tun",
    "--read-only",
    "--tmpfs",
    `/tmp:${tmpfs}`,
    "--tmpfs",
    `/run/vm:${tmpfs}`,
    "--pids-limit",
    "256",
    "--cpus",
    String(config.vcpus),
    ...dockerMemoryArgs(input.containerBytes),
    // A recovery has no egress at all: no network, no proxy.
    "--network",
    input.egress?.network ?? "none",
    ...telemetryEnv,
    ...hostVmMountArgs(config.imagesDir, `${key}.img`, `${HOST_VM_IMAGES_TARGET}/${key}.img`, true),
    ...hostVmMountArgs(config.dataDir, input.name, HOST_VM_DATA_TARGET, false),
    ...hostVmMountArgs(config.controlDir, input.controlScope, HOST_VM_CONTROL_TARGET, false),
    config.image,
    "--mode",
    input.mode,
    "--image-digest",
    key,
    "--vcpus",
    String(config.vcpus),
    "--memory-mib",
    String(input.guestMib),
    "--shutdown-grace-secs",
    String(config.shutdownGraceSeconds),
    ...(config.kvmGid === undefined ? [] : ["--kvm-gid", String(config.kvmGid)]),
    ...egressArgs(input.egress),
  ];
};

/**
 * Every `docker` call that starts a runner, in order: the run itself on Linux; on macOS the
 * create, the Mac link for a normal boot, then the start.
 */
export const hostVmRunnerStartCommands = (
  config: HostVmRunnerConfig,
  input: HostVmRunnerStartInput,
): ReadonlyArray<ReadonlyArray<string>> => {
  const args = hostVmRunnerArgv(config, input);
  const macVmd = config.macVmd;
  if (macVmd === undefined) return [args];
  return [
    args,
    ...(input.mode === "normal"
      ? [
          [
            "network",
            "connect",
            "--driver-opt",
            `com.docker.network.endpoint.ifname=${HOST_VM_MAC_VMD_LINK_INTERFACE}`,
            macVmd.vmdLinkNetwork,
            input.name,
          ],
        ]
      : []),
    ["start", input.name],
  ];
};

// ─── staged files ───────────────────────────────────────────────────────────

/**
 * Write `content` to `path` by a rename, so the runner never reads half a file. The control
 * directory is shared with the runner's uid: the temporary name is random and created exclusively
 * (`O_CREAT|O_EXCL`, never through a link planted there), and `rename` replaces whatever is at
 * `path` itself rather than following it.
 */
const writeAtomically = async (path: string, content: string, mode: number): Promise<void> => {
  const temporary = `${path}.tmp-${randomBytes(12).toString("hex")}`;
  try {
    await writeFile(temporary, content, { mode, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
};

/**
 * Stage the files the runner reads (`protocol.rs`) in a runner's control scope (`controlPath`,
 * `HostVmStorage.controlPath(scope)`). Only the base disk itself is mounted into the runner: its
 * config is staged beside the launch file, the first place the runner looks for it.
 */
export const stageHostVmLaunch = async (
  controlPath: string,
  base: { readonly key: string; readonly configPath: string },
  files: {
    readonly launch?: HostVmStagedLaunch;
    readonly recoveryTemplate?: HostVmStagedLaunch;
    readonly executorCaPem?: string;
  },
): Promise<void> => {
  const config = await readFile(base.configPath, "utf8");
  await writeAtomically(joinPath(controlPath, `${base.key}.config.json`), config, 0o644);
  if (files.launch !== undefined) {
    await writeAtomically(
      joinPath(controlPath, HOST_VM_LAUNCH_FILE[files.launch.mode]),
      `${JSON.stringify(files.launch)}\n`,
      // The runner reads it as uid 65532 through the directory it owns; nobody else can reach
      // the directory (2770).
      0o644,
    );
  }
  if (files.recoveryTemplate !== undefined) {
    await writeAtomically(
      joinPath(controlPath, HOST_VM_LAUNCH_FILE.recover),
      `${JSON.stringify(files.recoveryTemplate)}\n`,
      0o644,
    );
  }
  if (files.executorCaPem !== undefined) {
    await writeAtomically(
      joinPath(controlPath, HOST_VM_EXECUTOR_CA_FILE),
      files.executorCaPem,
      0o644,
    );
  }
};

const isMissingFile = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/**
 * The recovery template a launch staged in a runner's control scope, as a recovery boot takes it:
 * no secrets and no `dockerd`. Fails with code `adapter-unavailable` when it is gone.
 */
export const readHostVmRecoveryTemplate = async (
  controlPath: string,
  name: string,
): Promise<HostVmStagedLaunch> => {
  const path = joinPath(controlPath, HOST_VM_LAUNCH_FILE.recover);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) {
      throw codedError(
        "adapter-unavailable",
        `Host VM '${name}' has no recovery environment at ${path}; its launch staged one, and it is gone.`,
      );
    }
    throw error;
  }
  const parsed = Schema.decodeUnknownSync(stagedLaunchSchema)(JSON.parse(text));
  return { ...parsed, mode: "recover", secretEnv: {}, dockerd: false };
};
