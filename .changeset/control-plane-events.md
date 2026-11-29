---
"@sealant/api-contracts": minor
"@sealant/sdk": minor
---

Add `GET /v1/events`, a Server-Sent Events stream of an owner's lifecycle changes, so a caller
waiting on a workspace, run or session wakes when it changes instead of polling. The contract is
`controlPlaneEventSchema`: `workspace.status` (something that decides the workspace's status
changed), `run.status` and `session.status` (with the status the record now holds, and a session's
`exitCode`), and `resync`. Each event names the record and its owner, never output or secrets; read
the record for its state. Every stream starts with `resync` `subscribed`, so state read after it
misses no change, and carries `resync` `listen-lost` and `listen-resumed` when the control plane
could not listen for changes for a while. `ownerUserId` is required, as on every owner-scoped call,
and `workspaceId`, `runId` and `sessionId` narrow the stream (`controlPlaneEventsQuerySchema`,
`controlPlaneEventMatches`). The SDK does not use the stream yet.
