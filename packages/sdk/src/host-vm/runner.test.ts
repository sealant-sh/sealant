import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  hostVmEgressFlags,
  hostVmRunnerArgv,
  hostVmRunnerStartCommands,
  readHostVmRecoveryTemplate,
  stageHostVmLaunch,
  type HostVmRunnerConfig,
  type HostVmRunnerStartInput,
} from "./runner.js";

const DIGEST = `sha256:${"ab".repeat(32)}`;
const KEY = `sha256-${"ab".repeat(32)}`;

const config: HostVmRunnerConfig = {
  image: "runner@sha256:1",
  imagesDir: { path: "/state/vm-images" },
  dataDir: { path: "/state/vm-data" },
  controlDir: { path: "/state/c" },
  vcpus: 2,
  shutdownGraceSeconds: 20,
  stopTimeoutSeconds: 35,
};

const normal: HostVmRunnerStartInput = {
  name: "vm-1",
  controlScope: "s-1",
  mode: "normal",
  baseImageDigest: DIGEST,
  guestMib: 4096,
  containerBytes: 4096 * 1024 * 1024 + 512 * 1024 * 1024,
  runId: "run_1",
  egress: { network: "vm-1-isolated", proxyIp: "10.0.0.6", egress: "standard", allowTcpPorts: [] },
};

const valuesOf = (argv: readonly string[], flag: string): string[] =>
  argv.flatMap((arg, index) => (arg === flag ? [argv[index + 1] ?? ""] : []));

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("hostVmRunnerArgv", () => {
  it("jails a Linux runner with exactly four capabilities, KVM and TUN, on its isolated network", () => {
    const argv = hostVmRunnerArgv(config, normal);
    expect(argv.slice(0, 2)).toEqual(["run", "-d"]);
    expect(valuesOf(argv, "--cap-drop")).toEqual(["ALL"]);
    expect(valuesOf(argv, "--cap-add").toSorted()).toEqual([
      "NET_ADMIN",
      "SETGID",
      "SETPCAP",
      "SETUID",
    ]);
    expect(valuesOf(argv, "--device")).toEqual(["/dev/kvm:/dev/kvm", "/dev/net/tun:/dev/net/tun"]);
    expect(argv).toContain("--read-only");
    expect(argv).not.toContain("--privileged");
    expect(valuesOf(argv, "--network")).toEqual(["vm-1-isolated"]);
    expect(valuesOf(argv, "--mount")).toEqual([
      `type=bind,source=/state/vm-images/${KEY}.img,target=/var/lib/sealant/images/${KEY}.img,readonly`,
      "type=bind,source=/state/vm-data/vm-1,target=/var/lib/sealant/data",
      "type=bind,source=/state/c/s-1,target=/run/sealant",
    ]);
    expect(valuesOf(argv, "--proxy-ip")).toEqual(["10.0.0.6"]);
    expect(valuesOf(argv, "--image-digest")).toEqual([KEY]);
  });

  it("adds a caller's labels beside its own, and gives a recovery no network", () => {
    const argv = hostVmRunnerArgv(
      { ...config, labels: { "mend.node.managed": "true" } },
      { ...normal, mode: "recover", egress: undefined },
    );
    expect(valuesOf(argv, "--label")).toEqual([
      "sealant.host-vm=1",
      `sealant.host-vm.base-image=${DIGEST}`,
      "sealant.host-vm.mode=recover",
      "sealant.run=run_1",
      "mend.node.managed=true",
    ]);
    expect(valuesOf(argv, "--network")).toEqual(["none"]);
    expect(argv).not.toContain("--proxy-ip");
  });

  it("starts a Linux runner in one call, a macOS one by create, Mac link and start", () => {
    expect(hostVmRunnerStartCommands(config, normal)).toHaveLength(1);
    const mac = hostVmRunnerStartCommands(
      {
        ...config,
        macVmd: {
          host: "host.docker.internal",
          port: 7777,
          tokenPath: "/t",
          tokenHostPath: "/t",
          vmdLinkNetwork: "vmd-link",
        },
      },
      normal,
    );
    expect(mac.map((args) => args[0])).toEqual(["create", "network", "start"]);
  });
});

describe("hostVmEgressFlags", () => {
  it("lets a restricted runner out on its hosts' and mirrors' ports, never repeating 80 or 443", () => {
    expect(
      hostVmEgressFlags({
        mode: "restricted",
        allowHosts: [{ host: "a", ports: [443, 8443] }],
        allowMirrors: [{ name: "npm", port: 4873 }],
      }),
    ).toEqual({ egress: "restricted", allowTcpPorts: [4873, 8443] });
    expect(hostVmEgressFlags(undefined)).toEqual({ egress: "standard", allowTcpPorts: [] });
  });
});

describe("stageHostVmLaunch", () => {
  it("stages the image config, the boot file and the recovery template the runner reads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "host-vm-stage-"));
    scratch.push(dir);
    const configPath = join(dir, "image.config.json");
    await writeFile(configPath, '{"Env":[]}');
    await stageHostVmLaunch(
      dir,
      { key: KEY, configPath },
      {
        launch: { mode: "normal", bootEnv: { A: "1" }, secretEnv: { S: "x" }, dockerd: false },
        recoveryTemplate: { mode: "recover", bootEnv: { A: "1" }, secretEnv: {}, dockerd: false },
      },
    );
    expect(await readFile(join(dir, `${KEY}.config.json`), "utf8")).toBe('{"Env":[]}');
    expect(JSON.parse(await readFile(join(dir, "boot-env.json"), "utf8"))).toMatchObject({
      mode: "normal",
      secretEnv: { S: "x" },
    });
    expect((await stat(join(dir, "boot-env.json"))).mode & 0o777).toBe(0o644);
    expect(await readHostVmRecoveryTemplate(dir, "vm-1")).toEqual({
      mode: "recover",
      bootEnv: { A: "1" },
      secretEnv: {},
      dockerd: false,
    });
  });

  it("names the runner when its recovery template is gone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "host-vm-stage-"));
    scratch.push(dir);
    await expect(readHostVmRecoveryTemplate(dir, "vm-1")).rejects.toMatchObject({
      code: "adapter-unavailable",
      message: expect.stringContaining("Host VM 'vm-1' has no recovery environment"),
    });
  });
});
