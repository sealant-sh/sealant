---
"@sealant/sdk": minor
---

- A typed error from the API now carries its HTTP status: `SealantApiError.status` is `404` for a
  `RunNotFoundError`, `409` for a `WorkspaceConflictError`, and so on. Before, it was `undefined`
  for every one of them.
- `Runs.stream` (Effect) on a finished run delivers its whole record. It used to stop after the
  first 1,000 entries or so.
- `harness.run()` takes `timeoutMs`, and `run.wait()` takes `{ timeoutMs, signal }`. Both still give
  up after 30 minutes by default; `Infinity` waits for as long as the run goes, and aborting
  `signal` stops `wait()` with the signal's reason. A wait that runs out now rejects with
  `SealantTimeoutError` (same `code` as before, plus `timeoutMs`).
- `Sessions.attach` (Effect) and `session.attach()` take `maxReconnects`: how many cuts in a row
  they ride out before giving up (default 8). `Infinity` keeps reopening every 5 seconds or so, to
  outlast a control plane deploy. `SessionAttachError` has a `reason` (`initial-connect`,
  `disconnected`, `revoked`, `overflow`, `write-failed` or `defect`), which the Promise API passes
  on as `SealantApiError.reason`.
- Input sent on an attached session reaches it whole and in order however fast it is sent: a sender
  faster than the session reads is held back, where the API used to drop input past 256 writes in
  flight.
