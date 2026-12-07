---
"@sealant/validators": patch
"@sealant/db": patch
"@sealant/workspaces": patch
"@sealant/worker": patch
---

Prepare paired-node WireGuard resource tunnels at launch when `runtime.resources !== "none"`
(matching Boat's `createWorkspace` -> `link` ordering), enforce `workspace-without-resources` on
paired-node `resources: "none"` workspaces, support `SEALANT_NODE_RESOURCE_GATEWAY_IMAGE` +
`SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST` on non-Boat Docker installs, and auto-pull digest-pinned
gateway images on first use.
