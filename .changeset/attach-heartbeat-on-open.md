---
"@sealant/api-contracts": patch
---

The attach socket sends its first `heartbeat` as it opens, before `ready`, instead of 30 seconds
later, so a client can tell a dead connection from a quiet session from the start. A `heartbeat` is
the only frame that may come before `ready`.
