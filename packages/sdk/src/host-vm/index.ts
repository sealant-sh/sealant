/**
 * `@sealant/sdk/host-vm`: what a host needs to run sealant's `host-vm` workspaces itself, each one
 * a microVM of its own (Cloud Hypervisor on Linux KVM, or `mac-vmd` on Apple Silicon) inside a
 * jailed `sealant-vm-runner` container, behind a per-workspace egress proxy.
 *
 * sealant's worker runs it on a server; `mend node` runs it on a paired computer. Node only: it
 * drives the `docker` CLI and writes disks and control files on this machine.
 *
 * - `HostVmStorage`: base disks (one read-only ext4 image per image digest), data disks (one sparse
 *   image per runner), control scopes and launch headroom.
 * - `hostVmRunnerArgv` / `hostVmRunnerStartCommands`, `stageHostVmLaunch`: the runner's jail,
 *   mounts and staged boot files.
 * - `EgressProxyOrchestrator`: the workspace's `--internal` isolated network and its `<name>-proxy`.
 * - `buildProxyPolicyDocument`, `generateExecutorCa`: the proxy's policy and the run's executor CA.
 * - `probeIsolatedGatewaySupport`: whether this Docker Engine isolates a network's gateway.
 */
export * from "./child-process-env.js";
export * from "./cidr.js";
export * from "./disk.js";
export * from "./executor-ca.js";
export * from "./docker-command.js";
export * from "./egress-proxy.js";
export * from "./egress-proxy-policy.js";
export * from "./egress-proxy-types.js";
export * from "./isolated-network.js";
export * from "./memory-limits.js";
export * from "./proxy-admin-client.js";
export * from "./runner.js";
export * from "./runtime-call.js";
