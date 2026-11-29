---
"@sealant/sdk": minor
---

`@sealant/sdk/effect` is now the SDK for Effect programs, with no Promise in the way. It adds the
services `Workspaces`, `Runs`, `Sessions` and `SealantEvents`, each with its own `layer` and
`layerNoDeps`, composed as `SealantLayer` (fetch and the global `WebSocket` provided) and
`SealantLayerNoInfra` (bring your own `HttpClient` and `WebSocketConstructor`). `SealantConfig`
holds the base URL and the API key as `Redacted`, with `SealantConfig.layerFromEnv`. `ActingOwner`
and `RequestPriority` are per-fiber references, so one layer acts for any number of users. Every
failure is a `Schema.TaggedError`: the contract's, plus `SealantTransportError`,
`SealantStreamRefusedError`, `SealantWaitTimeoutError`, `WorkspaceSettledError`,
`SessionAttachError` and `SessionEndedError`. The root package re-exports it all as `SealantEffect`.

Waits are woken by `GET /v1/events` rather than a timer: `Workspaces.waitReady` and `waitStopped`,
`Runs.wait`, and the Promise facade's `ready()`, `stop()`, `events()` and `run.wait()` subscribe,
read once, and read again when an event or a `resync` says so. Against a control plane without
events, or a key that may not read them, they read on a short poll as before. `Runs.stream` follows
a run with no deadline unless given one.

`Sessions.attach` (and `session.attach()`) is a scoped duplex socket for `pty` and `pipe` sessions:
output records with their sequence, `write`, `resize`, `signal`, and `exit`, resolved by the `end`
frame alone. A socket cut without `end` is reopened from the record after the last one received,
with backoff, so no record is lost or repeated; input sent meanwhile waits for it. The Promise
attachment gains `signal()` and `exit`. `Workspaces.execSync` and `workspace.execSync()` run a
command in one request (`POST /v1/workspaces/:id/exec-sync`). `sealant.dispose()` is `close()`,
which now interrupts every call still running.
