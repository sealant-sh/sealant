---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

Live streams no longer hang on a dead connection or silently miss events.

- **A stream that fell behind says so.** `GET /v1/events` sends `resync` with the new reason
  `lagged` when the control plane dropped events a slow stream had not yet taken.
  `SealantEvents.stream` passes it on and `watch` wakes on it, so a waiter reads again instead of
  missing a change.
- **No hang on a half-open connection.** `SealantEvents.stream` and `Sessions.output` treat a stream
  that sends nothing for 45 seconds, not even its 15-second keep-alive, as cut, and reconnect from
  where they were. Before, a connection that died without closing (a laptop that slept, a dropped
  NAT mapping) left them waiting forever.
- **Long idle sessions stay attached.** `Sessions.attach` and `Sessions.output` give up only after
  cuts in quick succession. A connection that stayed open for 30 seconds before it was cut, such as
  one a proxy closes when idle, no longer counts toward the limit. Before, a session idle for hours
  behind such a proxy ran out of reconnects.
- **Output cut short at the end is named.** When a session's last output was skipped (the run's
  output budget withheld it, or the journal rotated it away) and the session then ended,
  `Sessions.output` and `Sessions.attach` now end with a chunk that has no bytes, whose
  `skippedFrom` and `sequence` name what is gone. A skipped run followed by more output is named on
  the next chunk, as before.
