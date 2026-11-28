---
"@sealant/sdk": patch
---

Polling loops no longer hold the caller's trace open for as long as an agent runs. A session's
`output()` read by paging (when the SSE stream is unavailable) continues the caller's trace for its
first page only. `record.stream()` continues it for its first read and its final drain, and
`run.wait()` for the changes it reads once the run has ended. The polls in between make no spans and
send no trace header, so each one is a short trace of its own on the server. Before, every poll
joined the caller's trace: a wait of 30 minutes added a few spans to it every half second.
