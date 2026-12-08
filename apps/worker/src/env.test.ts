import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseWorkerEnv, parseAppEnv, workerEnvConfig } from "@sealant/validators/env";
import { ConfigProvider, Effect } from "effect";
import { describe, expect, it } from "vitest";

describe("parseWorkerEnv · the host VM runtime", () => {
  const complete = {
    SEALANT_HOST_VM_IMAGE_DIR: "/var/lib/mend/vm-images",
    SEALANT_HOST_VM_DATA_DIR: "/var/lib/mend/vm-data",
    DOCKER_RUNTIME_ENABLED: "true",
    SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS: "10.240.0.0/16",
    WORKSPACE_CONTROL_SOCKET_HOST_DIR: "/run/sealant/sockets",
    SEALANT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
  };

  it("starts with both directories and what its egress proxies need", () => {
    const env = parseWorkerEnv({ ...complete, DEFAULT_RUNTIME_ADAPTER: "host-vm" });
    expect(env.SEALANT_HOST_VM_DATA_DIR).toBe("/var/lib/mend/vm-data");
  });

  it("refuses one directory without the other", () => {
    const { SEALANT_HOST_VM_DATA_DIR: _data, ...half } = complete;
    expect(() => parseWorkerEnv(half)).toThrow(/both SEALANT_HOST_VM_IMAGE_DIR/);
  });

  it("refuses to start host VMs it could not put behind a proxy", () => {
    const {
      SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS: _subnets,
      SEALANT_CREDENTIALS_KEY: _key,
      ...bare
    } = complete;
    expect(() => parseWorkerEnv(bare)).toThrow(
      /needs SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS, SEALANT_CREDENTIALS_KEY/,
    );
  });

  it("refuses host-vm as the default runtime without its directories", () => {
    expect(() => parseWorkerEnv({ DEFAULT_RUNTIME_ADAPTER: "host-vm" })).toThrow(
      /DEFAULT_RUNTIME_ADAPTER=host-vm requires SEALANT_HOST_VM_IMAGE_DIR/,
    );
  });

  it("validates mac-vmd host-vm configuration and requires all companion vars", () => {
    const macComplete = {
      ...complete,
      DEFAULT_RUNTIME_ADAPTER: "host-vm",
      SEALANT_HOST_VM_BACKEND: "mac-vmd",
      SEALANT_HOST_VM_IMAGE_HOST_PATH: "/Users/dev/Library/Application Support/mend/vm/images",
      SEALANT_HOST_VM_DATA_HOST_PATH: "/Users/dev/Library/Application Support/mend/vm/data",
      SEALANT_MAC_VMD_PORT: "7422",
      SEALANT_MAC_VMD_TOKEN_FILE: "/run/sealant-vmd/token",
      SEALANT_MAC_VMD_TOKEN_HOST_PATH: "/Users/dev/.config/mend/vmd-token",
      SEALANT_MAC_VMD_NETWORK: "mend-vmd-link",
    };
    const parsed = parseWorkerEnv(macComplete);
    expect(parsed.SEALANT_HOST_VM_BACKEND).toBe("mac-vmd");
    expect(parsed.SEALANT_MAC_VMD_HOST).toBe("host.docker.internal");
    expect(parsed.SEALANT_MAC_VMD_PORT).toBe(7422);

    const {
      SEALANT_MAC_VMD_PORT: _port,
      SEALANT_HOST_VM_DATA_HOST_PATH: _dataHost,
      ...incomplete
    } = macComplete;
    expect(() => parseWorkerEnv(incomplete)).toThrow(
      /SEALANT_HOST_VM_BACKEND=mac-vmd requires .*SEALANT_HOST_VM_DATA_HOST_PATH.*SEALANT_MAC_VMD_PORT/,
    );
  });
});

describe("parseWorkerEnv", () => {
  it.each([
    { SEALANT_BOAT_AUTOMATIC_PARKING: "false", SEALANT_BOAT_PARKING_DELAY_SECONDS: "3600" },
    { SEALANT_BOAT_AUTOMATIC_PARKING: "yes", SEALANT_BOAT_PARKING_DELAY_SECONDS: "1" },
  ])("starts with the retired Boat parking settings %o still set, and ignores them", (retired) => {
    const env = parseWorkerEnv(retired);
    expect(env).not.toHaveProperty("SEALANT_BOAT_AUTOMATIC_PARKING");
    expect(env).not.toHaveProperty("SEALANT_BOAT_PARKING_DELAY_SECONDS");
  });

  it.each(["usr_proof", "usr_proof,usr_second", "*", "usr_ proof,"])(
    "starts with the retired Boat owner list %s still set, and ignores it",
    (owners) => {
      for (const env of [
        parseWorkerEnv({ SEALANT_BOAT_ADMISSION_OWNER_IDS: owners }),
        parseAppEnv({ SEALANT_BOAT_ADMISSION_OWNER_IDS: owners }),
      ])
        expect(env).not.toHaveProperty("SEALANT_BOAT_ADMISSION_OWNER_IDS");
    },
  );

  it.each(["10.0.0.41", "49.12.133.97", "not-an-ip", ""])(
    "starts with the retired Boat gateway endpoint %j still set, and ignores it",
    (endpoint) => {
      // Alone, and beside a complete configuration: it is never read, so no value of it is refused.
      const alone = parseWorkerEnv({ SEALANT_BOAT_GATEWAY_ENDPOINT: endpoint });
      expect(alone).not.toHaveProperty("SEALANT_BOAT_GATEWAY_ENDPOINT");
      expect(alone.SEALANT_BOAT_GATEWAY_RELAY_HOST).toBeUndefined();
      const configured = parseWorkerEnv({
        SEALANT_BOAT_API_KEY: "test-key-for-local-only",
        SEALANT_BOAT_DEPLOYMENT_ID: "test",
        SEALANT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
        SEALANT_BOAT_GATEWAY_HOST_ID: "11111111-2222-4333-8444-555555555555",
        SEALANT_BOAT_GATEWAY_RELAY_HOST: "127.0.0.1",
        SEALANT_BOAT_GATEWAY_IMAGE: `sha256:${"a".repeat(64)}`,
        SEALANT_BOAT_GATEWAY_ENDPOINT: endpoint,
      });
      expect(configured).not.toHaveProperty("SEALANT_BOAT_GATEWAY_ENDPOINT");
      expect(configured.SEALANT_BOAT_GATEWAY_RELAY_HOST).toBe("127.0.0.1");
    },
  );

  it("requires the complete reconciliation contract without changing runtime selection", () => {
    expect(parseWorkerEnv({}).SEALANT_BOAT_API_KEY).toBeUndefined();
    // The key brings the cipher; a deployment name alone needs nothing.
    expect(() => parseWorkerEnv({ SEALANT_BOAT_API_KEY: "test-key-for-local-only" })).toThrow(
      "SEALANT_CREDENTIALS_KEY",
    );
    expect(parseWorkerEnv({ SEALANT_BOAT_DEPLOYMENT_ID: "test" }).SEALANT_BOAT_DEPLOYMENT_ID).toBe(
      "test",
    );
    expect(
      parseWorkerEnv({
        SEALANT_BOAT_API_KEY: "test-key-for-local-only",
        SEALANT_BOAT_DEPLOYMENT_ID: "test",
        SEALANT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
      }),
    ).toMatchObject({ DEFAULT_RUNTIME_ADAPTER: "docker", SEALANT_BOAT_DEPLOYMENT_ID: "test" });
  });
  it("requires an immutable and complete optional Docker gateway configuration", () => {
    const base = {
      SEALANT_BOAT_API_KEY: "test-key-for-local-only",
      SEALANT_BOAT_DEPLOYMENT_ID: "test",
      SEALANT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
    };
    const gateway = {
      SEALANT_BOAT_GATEWAY_HOST_ID: "11111111-2222-4333-8444-555555555555",
      SEALANT_BOAT_GATEWAY_RELAY_HOST: "172.17.0.1",
      SEALANT_BOAT_GATEWAY_IMAGE: `sha256:${"a".repeat(64)}`,
    };
    expect(parseWorkerEnv({ ...base, ...gateway })).toMatchObject(gateway);
    // All of the gateway's settings, or none: any one alone refuses the worker's start.
    for (const [key, value] of Object.entries(gateway))
      expect(() => parseWorkerEnv({ ...base, [key]: value }), key).toThrow("complete gateway");
    for (const key of ["SEALANT_BOAT_GATEWAY_HOST_ID", "SEALANT_BOAT_GATEWAY_IMAGE"] as const) {
      const { [key]: _missing, ...partial } = gateway;
      expect(() => parseWorkerEnv({ ...base, ...partial }), key).toThrow("complete gateway");
    }
    expect(() =>
      parseWorkerEnv({ ...base, ...gateway, SEALANT_BOAT_GATEWAY_IMAGE: "gateway:latest" }),
    ).toThrow();
    expect(() => parseWorkerEnv({ ...base, ...gateway, DOCKER_RUNTIME_ENABLED: "false" })).toThrow(
      "Docker resource host",
    );
    // Every tunnel is carried over HTTPS to the relay host, so a gateway without one cannot be
    // reached: the start is refused, and the refusal names the variable.
    const { SEALANT_BOAT_GATEWAY_RELAY_HOST: _relay, ...carriedOnly } = gateway;
    expect(() => parseWorkerEnv({ ...base, ...carriedOnly })).toThrow(
      "Boat resource reconciliation requires SEALANT_BOAT_GATEWAY_RELAY_HOST",
    );
    // The address VMs once dialled over UDP does not stand in for it.
    expect(() =>
      parseWorkerEnv({ ...base, ...carriedOnly, SEALANT_BOAT_GATEWAY_ENDPOINT: "10.0.0.41" }),
    ).toThrow("Boat resource reconciliation requires SEALANT_BOAT_GATEWAY_RELAY_HOST");
    expect(() =>
      parseWorkerEnv({ ...base, ...carriedOnly, SEALANT_BOAT_GATEWAY_RELAY_HOST: "not-an-ip" }),
    ).toThrow();
    // The gateway port is published on the relay host: every interface is never one address.
    expect(() =>
      parseWorkerEnv({ ...base, ...carriedOnly, SEALANT_BOAT_GATEWAY_RELAY_HOST: "0.0.0.0" }),
    ).toThrow("not 0.0.0.0");
  });
  it("requires one credential source with the cipher, including file-only gateway configuration", () => {
    const base = {
      SEALANT_BOAT_API_KEY_FILE: "/run/secrets/boat-api-key",
      SEALANT_BOAT_DEPLOYMENT_ID: "proof",
      SEALANT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
    };
    expect(parseWorkerEnv(base).SEALANT_BOAT_API_KEY_FILE).toBe(base.SEALANT_BOAT_API_KEY_FILE);
    expect(parseWorkerEnv(base).SEALANT_BOAT_API_KEY).toBeUndefined();
    expect(() =>
      parseWorkerEnv({ ...base, SEALANT_BOAT_API_KEY: "test-key-for-local-only" }),
    ).toThrow("exactly one");
    // The deployment is optional: the install keeps a name of its own. The cipher is not.
    const { SEALANT_BOAT_DEPLOYMENT_ID: _deployment, ...unnamed } = base;
    expect(parseWorkerEnv(unnamed).SEALANT_BOAT_DEPLOYMENT_ID).toBeUndefined();
    const { SEALANT_CREDENTIALS_KEY: _cipher, ...unsealed } = base;
    expect(() => parseWorkerEnv(unsealed)).toThrow("SEALANT_CREDENTIALS_KEY");
    expect(() => parseWorkerEnv({ ...base, SEALANT_BOAT_API_KEY_FILE: "relative" })).toThrow();
    expect(
      parseWorkerEnv({
        ...base,
        SEALANT_BOAT_GATEWAY_HOST_ID: "11111111-2222-4333-8444-555555555555",
        SEALANT_BOAT_GATEWAY_RELAY_HOST: "127.0.0.1",
        SEALANT_BOAT_GATEWAY_IMAGE: `sha256:${"a".repeat(64)}`,
      }).DEFAULT_RUNTIME_ADAPTER,
    ).toBe("docker");
  });
  it("serves Boat workspaces where the state directory is set, with the gateway complete", () => {
    const base = {
      SEALANT_BOAT_API_KEY_FILE: "/run/secrets/boat-api-key",
      SEALANT_BOAT_DEPLOYMENT_ID: "proof",
      SEALANT_BOAT_GATEWAY_HOST_ID: "11111111-2222-4333-8444-555555555555",
      SEALANT_BOAT_GATEWAY_RELAY_HOST: "127.0.0.1",
      SEALANT_BOAT_GATEWAY_IMAGE: `sha256:${"a".repeat(64)}`,
      SEALANT_BOAT_BUILDER_OWNER: "11111111-2222-4333-8444-555555555555",
      SEALANT_BOAT_STATE_DIRECTORY: "/var/lib/sealant/boat",
      SEALANT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
    };
    expect(parseWorkerEnv(base).SEALANT_BOAT_BUILDER_OWNER).toBe(base.SEALANT_BOAT_BUILDER_OWNER);
    // A gateway without its relay host is half a gateway, and the retired endpoint is no
    // substitute: the refusal names the variable that is missing.
    const { SEALANT_BOAT_GATEWAY_RELAY_HOST: _relayHost, ...unrelayed } = base;
    for (const env of [unrelayed, { ...unrelayed, SEALANT_BOAT_GATEWAY_ENDPOINT: "49.12.133.97" }])
      expect(() => parseWorkerEnv(env)).toThrow(
        "Boat resource reconciliation requires SEALANT_BOAT_GATEWAY_RELAY_HOST",
      );
    const without = (key: string) =>
      Object.fromEntries(Object.entries(base).filter(([name]) => name !== key));
    // The key, the deployment and the builder owner are each optional: stored keys alone run
    // Boat, and the install keeps its own names.
    for (const key of [
      "SEALANT_BOAT_API_KEY_FILE",
      "SEALANT_BOAT_DEPLOYMENT_ID",
      "SEALANT_BOAT_BUILDER_OWNER",
    ])
      expect(parseWorkerEnv(without(key)).SEALANT_BOAT_STATE_DIRECTORY, key).toBe(
        base.SEALANT_BOAT_STATE_DIRECTORY,
      );
    for (const key of [
      "SEALANT_BOAT_STATE_DIRECTORY",
      "SEALANT_CREDENTIALS_KEY",
      "SEALANT_BOAT_GATEWAY_HOST_ID",
      "SEALANT_BOAT_GATEWAY_RELAY_HOST",
      "SEALANT_BOAT_GATEWAY_IMAGE",
    ])
      expect(() => parseWorkerEnv(without(key)), key).toThrow();
    // With its gateway, Boat still runs beside the Docker resource host.
    expect(() => parseWorkerEnv({ ...base, DOCKER_RUNTIME_ENABLED: "false" })).toThrow(
      "Docker resource host",
    );
  });
  it("serves Boat workspaces from the state directory and the cipher alone, with no resource gateway and no Docker host", () => {
    const base = {
      SEALANT_BOAT_API_KEY_FILE: "/run/secrets/boat-api-key",
      SEALANT_BOAT_DEPLOYMENT_ID: "proof",
      SEALANT_BOAT_BUILDER_OWNER: "11111111-2222-4333-8444-555555555555",
      SEALANT_BOAT_STATE_DIRECTORY: "/var/lib/sealant/boat",
      SEALANT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
    };
    const env = parseWorkerEnv(base);
    expect(env).toMatchObject(base);
    expect(env.SEALANT_BOAT_GATEWAY_HOST_ID).toBeUndefined();
    expect(env.SEALANT_BOAT_GATEWAY_RELAY_HOST).toBeUndefined();
    expect(env.SEALANT_BOAT_GATEWAY_IMAGE).toBeUndefined();
    // The Docker host and the default runtime are the gateway's requirements, not Boat's: a
    // worker with no Docker at all, and any other default runtime, starts.
    for (const runtime of [
      { DOCKER_RUNTIME_ENABLED: "false" },
      { DOCKER_RUNTIME_ENABLED: "false", DEFAULT_RUNTIME_ADAPTER: "boat" },
      { DEFAULT_RUNTIME_ADAPTER: "boat" },
    ])
      expect(parseWorkerEnv({ ...base, ...runtime })).toMatchObject({ ...base });
    // The state directory and the cipher are what launching needs; the rest is optional.
    const without = (key: string) =>
      Object.fromEntries(Object.entries(base).filter(([name]) => name !== key));
    expect(() => parseWorkerEnv(without("SEALANT_BOAT_STATE_DIRECTORY"))).toThrow(
      "SEALANT_BOAT_STATE_DIRECTORY",
    );
    expect(() => parseWorkerEnv(without("SEALANT_CREDENTIALS_KEY"))).toThrow(
      "SEALANT_CREDENTIALS_KEY",
    );
    expect(
      parseWorkerEnv({
        SEALANT_BOAT_STATE_DIRECTORY: base.SEALANT_BOAT_STATE_DIRECTORY,
        SEALANT_CREDENTIALS_KEY: base.SEALANT_CREDENTIALS_KEY,
      }).SEALANT_BOAT_API_KEY_FILE,
    ).toBeUndefined();
  });
  it("removes unused Boat images hourly by default, with documented bounds an operator may change", () => {
    const base = {
      SEALANT_BOAT_STATE_DIRECTORY: "/var/lib/sealant/boat",
      SEALANT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
    };
    expect(parseWorkerEnv(base)).toMatchObject({
      SEALANT_BOAT_IMAGE_GC_ENABLED: true,
      SEALANT_BOAT_IMAGE_GC_INTERVAL_MS: 3_600_000,
      SEALANT_BOAT_IMAGE_RESUME_DAYS: 14,
      SEALANT_BOAT_IMAGE_MIN_AGE_HOURS: 24,
    });
    expect(
      parseWorkerEnv({
        ...base,
        SEALANT_BOAT_IMAGE_GC_ENABLED: "false",
        SEALANT_BOAT_IMAGE_RESUME_DAYS: "30",
        SEALANT_BOAT_IMAGE_MIN_AGE_HOURS: "72",
      }),
    ).toMatchObject({
      SEALANT_BOAT_IMAGE_GC_ENABLED: false,
      SEALANT_BOAT_IMAGE_RESUME_DAYS: 30,
      SEALANT_BOAT_IMAGE_MIN_AGE_HOURS: 72,
    });
    // A bound of zero would remove an image a moment after its run ended.
    expect(() => parseWorkerEnv({ ...base, SEALANT_BOAT_IMAGE_MIN_AGE_HOURS: "0" })).toThrow();
    expect(() => parseWorkerEnv({ ...base, SEALANT_BOAT_IMAGE_RESUME_DAYS: "0" })).toThrow();
  });
  it("refuses a half-set resource gateway at start, naming the variables that are missing", () => {
    const base = {
      SEALANT_BOAT_API_KEY_FILE: "/run/secrets/boat-api-key",
      SEALANT_BOAT_DEPLOYMENT_ID: "proof",
      SEALANT_BOAT_BUILDER_OWNER: "11111111-2222-4333-8444-555555555555",
      SEALANT_BOAT_STATE_DIRECTORY: "/var/lib/sealant/boat",
      SEALANT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
    };
    const gateway = {
      SEALANT_BOAT_GATEWAY_HOST_ID: "11111111-2222-4333-8444-555555555555",
      SEALANT_BOAT_GATEWAY_RELAY_HOST: "127.0.0.1",
      SEALANT_BOAT_GATEWAY_IMAGE: `sha256:${"a".repeat(64)}`,
    };
    const names = Object.keys(gateway);
    // One or two of the three: the refusal names exactly what is not set, and nothing that is.
    for (const set of [
      ...names.map((name) => [name]),
      ...names.map((name) => names.filter((other) => other !== name)),
    ]) {
      const missing = names.filter((name) => !set.includes(name));
      const partial = Object.fromEntries(
        Object.entries(gateway).filter(([name]) => set.includes(name)),
      );
      let message = "";
      try {
        parseWorkerEnv({ ...base, ...partial });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message, set.join("+")).toContain(
        `and ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set`,
      );
      for (const name of missing)
        expect(message, set.join("+")).toContain(`Boat resource reconciliation requires ${name}`);
      for (const name of set)
        expect(message, set.join("+")).not.toContain(
          `Boat resource reconciliation requires ${name}`,
        );
      expect(message).toContain("or none of them to run Boat without a resource gateway");
    }
    // All three, or none, start.
    expect(parseWorkerEnv({ ...base, ...gateway })).toMatchObject(gateway);
    expect(parseWorkerEnv(base).SEALANT_BOAT_GATEWAY_IMAGE).toBeUndefined();
  });

  it("keeps legacy bind mode when Compose interpolates an unset mapping as empty", () => {
    const env = parseWorkerEnv({ SEALANT_DOCKER_VOLUME_MAPPINGS: "" });

    expect(env.SEALANT_DOCKER_VOLUME_MAPPINGS).toBeUndefined();
  });

  it("preserves strict Docker volume mappings for semantic parsing at worker startup", () => {
    const mappings = JSON.stringify([
      { logicalRoot: "/var/lib/mend/store", volumeName: "mend-store" },
      { logicalRoot: "/run/sealant/sockets", volumeName: "sealant-sockets" },
    ]);

    const env = parseWorkerEnv({ SEALANT_DOCKER_VOLUME_MAPPINGS: mappings });

    expect(env.SEALANT_DOCKER_VOLUME_MAPPINGS).toBe(mappings);
  });

  it("treats an empty workspace network as unset and keeps a named one", () => {
    expect(
      parseWorkerEnv({ SEALANT_DOCKER_WORKSPACE_NETWORK: "" }).SEALANT_DOCKER_WORKSPACE_NETWORK,
    ).toBeUndefined();
    expect(
      parseWorkerEnv({ SEALANT_DOCKER_WORKSPACE_NETWORK: "mend_default" })
        .SEALANT_DOCKER_WORKSPACE_NETWORK,
    ).toBe("mend_default");
  });

  it("refuses egress guard settings without per-workspace networks, and a shared network beside them", () => {
    expect(() => parseWorkerEnv({ SEALANT_OPERATOR_ALLOWED_PRIVATE_EGRESS: "10.0.0.5" })).toThrow(
      /SEALANT_OPERATOR_ALLOWED_PRIVATE_EGRESS applies only with SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS/,
    );
    expect(() => parseWorkerEnv({ SEALANT_HOST_PUBLIC_IPS: "auto" })).toThrow(
      /SEALANT_HOST_PUBLIC_IPS applies only/,
    );
    expect(() =>
      parseWorkerEnv({
        SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS: "10.233.0.0/16",
        SEALANT_DOCKER_WORKSPACE_NETWORK: "mend_default",
      }),
    ).toThrow(/cannot both be set/);
    const env = parseWorkerEnv({
      SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS: "10.233.0.0/16",
      SEALANT_OPERATOR_ALLOWED_PRIVATE_EGRESS: "192.168.10.0/24",
      SEALANT_DOCKER_WORKSPACE_MIRROR_CONTAINERS: "mend-npm-mirror:npm-mirror",
    });
    expect(env.SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS).toBe("10.233.0.0/16");
    // Compose passes an unset variable as empty: still unset.
    expect(
      parseWorkerEnv({ SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS: "", SEALANT_HOST_PUBLIC_IPS: "" })
        .SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS,
    ).toBeUndefined();
  });

  it("keeps the registry mirrors and their container for the adapters to parse", () => {
    const env = parseWorkerEnv({
      SEALANT_DOCKER_REGISTRY_MIRRORS: "http://mend-docker-mirror:5000",
      SEALANT_DOCKER_REGISTRY_MIRROR_CONTAINER: "mend-docker-mirror",
    });
    expect(env.SEALANT_DOCKER_REGISTRY_MIRRORS).toBe("http://mend-docker-mirror:5000");
    expect(env.SEALANT_DOCKER_REGISTRY_MIRROR_CONTAINER).toBe("mend-docker-mirror");
    expect(
      parseWorkerEnv({ SEALANT_DOCKER_REGISTRY_MIRRORS: "" }).SEALANT_DOCKER_REGISTRY_MIRRORS,
    ).toBeUndefined();
  });

  it("keeps the metadata guard image, and leaves an empty one to the adapter's default", () => {
    expect(
      parseWorkerEnv({ SEALANT_DOCKER_NETWORK_GUARD_IMAGE: "mirror.local/busybox:1.37" })
        .SEALANT_DOCKER_NETWORK_GUARD_IMAGE,
    ).toBe("mirror.local/busybox:1.37");
    expect(
      parseWorkerEnv({ SEALANT_DOCKER_NETWORK_GUARD_IMAGE: "" }).SEALANT_DOCKER_NETWORK_GUARD_IMAGE,
    ).toBeUndefined();
  });

  it("refuses a retired one-image MicroVM setting instead of ignoring it", () => {
    expect(() =>
      parseWorkerEnv({
        SEALANT_MICROVM_IMAGE_ARN: "arn:aws:lambda:eu-central-1:123456789012:microvm-image:base",
      }),
    ).toThrow(/SEALANT_MICROVM_IMAGE_ARN is retired/);
  });

  it("needs the build role where MicroVM is the default runtime", () => {
    expect(() => parseWorkerEnv({ DEFAULT_RUNTIME_ADAPTER: "microvm" })).toThrow(
      /SEALANT_MICROVM_BUILD_ROLE_ARN/,
    );
    expect(
      parseWorkerEnv({
        DEFAULT_RUNTIME_ADAPTER: "microvm",
        SEALANT_MICROVM_BUILD_ROLE_ARN: "arn:aws:iam::123456789012:role/sealant-microvm-build",
        SEALANT_MICROVM_MEMORY_MIB: "8192",
      }),
    ).toMatchObject({ SEALANT_MICROVM_MEMORY_MIB: 8192 });
  });

  it("loads the GitHub App private key from GITHUB_APP_PRIVATE_KEY_PATH", () => {
    const tempDirectory = mkdtempSync(join(tmpdir(), "sealant-worker-github-key-"));
    const privateKeyPath = join(tempDirectory, "github-app.private-key.pem");
    const privateKey = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "test-private-key",
      "-----END RSA PRIVATE KEY-----",
      "",
    ].join("\n");

    try {
      writeFileSync(privateKeyPath, privateKey, "utf8");

      // Read as the worker reads it: through `Config`, from the provider the test gives.
      const env = Effect.runSync(
        workerEnvConfig.parse(
          ConfigProvider.fromEnv({
            env: { GITHUB_APP_ID: "123456", GITHUB_APP_PRIVATE_KEY_PATH: privateKeyPath },
          }),
        ),
      );

      expect(env.GITHUB_APP_PRIVATE_KEY_PATH).toBe(privateKeyPath);
      expect(env.GITHUB_APP_PRIVATE_KEY).toBe(privateKey);
    } finally {
      rmSync(tempDirectory, { force: true, recursive: true });
    }
  });

  it("validates SEALANT_NODE_RESOURCE_GATEWAY_* independently of Boat", () => {
    const cipher = Buffer.alloc(32, 9).toString("base64");
    const image = `ghcr.io/sealant-sh/sealant-boat-gateway-next@sha256:${"a".repeat(64)}`;
    expect(
      parseWorkerEnv({
        SEALANT_CREDENTIALS_KEY: cipher,
        SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST: "172.18.0.1",
        SEALANT_NODE_RESOURCE_GATEWAY_IMAGE: image,
      }),
    ).toMatchObject({
      SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST: "172.18.0.1",
      SEALANT_NODE_RESOURCE_GATEWAY_IMAGE: image,
    });
    expect(() =>
      parseWorkerEnv({
        SEALANT_CREDENTIALS_KEY: cipher,
        SEALANT_NODE_RESOURCE_GATEWAY_IMAGE: image,
      }),
    ).toThrow(/SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST/);
    expect(() =>
      parseWorkerEnv({
        SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST: "172.18.0.1",
        SEALANT_NODE_RESOURCE_GATEWAY_IMAGE: image,
      }),
    ).toThrow(/SEALANT_CREDENTIALS_KEY/);
    expect(() =>
      parseWorkerEnv({
        SEALANT_CREDENTIALS_KEY: cipher,
        SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST: "0.0.0.0",
        SEALANT_NODE_RESOURCE_GATEWAY_IMAGE: image,
      }),
    ).toThrow(/not 0\.0\.0\.0/);
  });
});
