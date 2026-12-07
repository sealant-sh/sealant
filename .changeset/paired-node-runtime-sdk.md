---
"@sealant/api-contracts": minor
"@sealant/sdk": minor
---

Add paired compute node contracts, runtime family, and Effect SDK `Nodes` service:

- Expose `NodesGroup` (`POST /v1/nodes/pairings`, `GET /v1/nodes`, `GET /v1/nodes/:nodeId`,
  `DELETE /v1/nodes/:nodeId`) on `ControlPlaneAPI`, add `"paired-node"` to `runtimeAdapterIds`, and
  accept optional `nodeId` on `CreateWorkspaceRequest`.
- Add the `Nodes` Effect service (`pair`, `list`, `get`, `revoke`) and node operation helpers
  (`createNodePairingOp`, `listNodesOp`, `getNodeOp`, `revokeNodeOp`) to `@sealant/sdk/effect`,
  wired into `SealantLayer` and `SealantLayerNoInfra`.
- Accept optional `nodeId` and `nodeRuntime` (`"docker" | "host-vm"`) on workspace `CreateOptions`
  to target an owner-scoped paired personal compute node.
