---
"@sealant/sdk": patch
---

Polling loops no longer hold the caller's trace open for as long as an agent runs. In `run.wait()`,
`record.stream()` and a session's `output()` read by paging (when the SSE stream is unavailable),
only the calls that open and close the loop continue the caller's trace. The polls in between make
no spans and send no trace header, so each one is a short trace of its own on the server. Before,
every poll joined the caller's trace: a wait of 30 minutes added a few spans to it every half
second.
