---
"@sealant/api-contracts": minor
"@sealant/sdk": minor
---

Add owner-scoped paired-node local attach ticket endpoints
(`POST /v1/nodes/:nodeId/local-tickets/{grant,renew,revoke}`) and matching `@sealant/sdk/effect`
`Nodes` methods (`grantLocalTicket`, `renewLocalTicket`, `revokeLocalTickets`) so callers can
deliver short-lived, single-use loopback attach grants, renew SSH key-validation leases, and revoke
active local attach grants on paired compute nodes.
