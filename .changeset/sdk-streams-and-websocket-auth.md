---
"@sealant/sdk": patch
---

Long runs and sessions no longer look finished when they are not, and the API key stays out of URLs.

- `run.record.stream()` follows the run until it is terminal, however long it takes. Before, it
  stopped quietly after 30 minutes, so a longer run looked finished. It takes `signal` to stop
  early, and `timeoutMs` to throw the new `SealantTimeoutError` (code `run_stream_timeout`) when the
  run outlasts it.
- `session.output()` ends only when sealant says the session ended. When its connection is cut
  (sealant restarting or being deployed, a proxy timing out), it reconnects and carries on from the
  next chunk. Before, a cut looked like the session's process exiting.
- `session.attach()` and `workspace.forward()` send the API key in the WebSocket upgrade's
  `Authorization` header. Before, it went in the URL as `?token=`, where proxy and access logs kept
  it. sealant has always accepted the header, so no server change is needed.
