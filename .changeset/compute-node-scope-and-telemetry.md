---
"@sealant/api-contracts": minor
"@sealant/sdk": minor
---

Add personal vs. organization scope (`scope: "personal" | "organization"`) to paired compute nodes
and pairings, optional `organizationId` access scoping on node APIs and workspace creation
(`nodeOrganizationId`), and optional live free-resource telemetry fields (`memoryAvailableBytes`,
`cpuLoad1m`, `activeWorkspaces`, `maxWorkspaces`, `draining`) on `ComputeNodeCapabilities`.
