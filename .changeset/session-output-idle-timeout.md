---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

`session.output()` no longer hangs on a dead connection.

A session's output stream that sends nothing, not even a heartbeat, for 45 seconds is taken for a
half-open socket (a proxy that dropped it, a laptop that slept) and is reopened from the chunk after
the last one received, as any other cut is. Set `idleTimeoutMs` on `output()` to change the wait.
