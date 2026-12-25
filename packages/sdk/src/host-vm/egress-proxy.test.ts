import { describe, expect, it } from "vitest";

import { EGRESS_PROXY_GID, EGRESS_PROXY_UID, egressProxyCreateArgv } from "./egress-proxy.js";

const input = {
  name: "vm-1-proxy",
  workspaceContainer: "vm-1",
  image: "egress-proxy@sha256:1",
  isolatedNetwork: "vm-1-isolated",
  proxyIp: "10.0.0.14",
  controlMountArgs: ["--mount", "type=bind,source=/c/vm-1-proxy,target=/run/sealant"],
};

const userOf = (argv: ReadonlyArray<string>): string | undefined =>
  argv[argv.indexOf("--user") + 1];

describe("egressProxyCreateArgv", () => {
  it("runs the proxy as its own user in root's group unless the host names another group", () => {
    expect(userOf(egressProxyCreateArgv(input))).toBe(
      `${String(EGRESS_PROXY_UID)}:${String(EGRESS_PROXY_GID)}`,
    );
    expect(userOf(egressProxyCreateArgv({ ...input, groupId: 1000 }))).toBe(
      `${String(EGRESS_PROXY_UID)}:1000`,
    );
  });

  it("keeps every hardening flag whichever group it runs as", () => {
    const argv = egressProxyCreateArgv({ ...input, groupId: 1000 });
    expect(argv).toContain("--read-only");
    expect(argv[argv.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(argv[argv.indexOf("--security-opt") + 1]).toBe("no-new-privileges:true");
    expect(argv[argv.indexOf("--ip") + 1]).toBe("10.0.0.14");
  });
});
