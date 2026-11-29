---
"@sealant/api-contracts": minor
---

Session output is served from sealantd's session output journal. The attach socket
(`GET /v1/sessions/:sessionId/attach`) now takes `pipe` sessions as well as `pty` ones, takes
`?fromSequence=` as another name for `?from=` (a journal sequence), and sends JSON text frames
described by `sessionAttachServerFrameSchema`: `seq` (the next binary frame's journal sequence),
`error` (a refused client frame; the socket stays open) and `end` (now carrying `status`, `exitCode`
and `exitSignal`, before a clean close). A close without `end` means the output was cut. Clients
send `signal` as well as `resize` (`sessionAttachClientFrameSchema`); resize is refused for a `pipe`
session. A `session:read` token may now open the socket to watch; input, resize and signal still
take `session:input`.

The output stream (`GET /v1/sessions/:sessionId/output/stream`) takes `?fromSequence=` for the same
journal numbering, read straight from the daemon, and `Last-Event-ID`. `?from=` keeps counting the
run's telemetry record, as `outputHighWater` and the output range endpoint do. Add
`sessionEndedSchema`, the `end` event's data, and the `run.recording` control-plane event, sent when
a run's record starts.
