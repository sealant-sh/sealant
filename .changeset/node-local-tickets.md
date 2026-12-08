---
"@sealant/api-contracts": minor
"@sealant/sdk": minor
---

Add owner-scoped paired-node local attach ticket RPC endpoints
(`POST /v1/nodes/:nodeId/local-tickets/{grant,renew,revoke}`) and `@sealant/sdk/effect`
`Nodes.{grantLocalTicket,renewLocalTicket,revokeLocalTickets}` so callers can push SHA-256 local
loopback attach grants, extend SSH validation leases, and revoke active grants over `NodeWssHub`.
