---
"@sealant/api-contracts": minor
"@sealant/sdk": minor
---

Add `@sealant/sdk/host-vm`, the parts of sealant's `host-vm` runtime a host needs to run microVM
workspaces itself (Node only): `HostVmStorage` (base and data disks, headroom), the
`sealant-vm-runner` jail and staged boot files (`hostVmRunnerArgv`, `hostVmRunnerStartCommands`,
`stageHostVmLaunch`, `readHostVmRecoveryTemplate`, the pinned `DEFAULT_HOST_VM_RUNNER_IMAGE`), the
per-workspace egress proxy and its isolated network (`EgressProxyOrchestrator`,
`probeIsolatedGatewaySupport`, the proxy admin client and policy types). sealant's worker and
`mend node` on a paired computer now share one copy.
