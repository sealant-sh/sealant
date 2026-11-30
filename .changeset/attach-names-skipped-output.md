---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

Session output now says when records are gone instead of jumping over them silently, and an
attachment no longer grows without bound or retries a revoked credential.

- **Skipped output is named.** When the session's output journal has already rotated away records a
  reader asked for (a `fromSequence` older than the journal, or a reader that fell behind it), the
  attach socket sends a `skipped` text frame (`sessionAttachSkippedFrameSchema`, `from` and `to` as
  decimal strings) before the next record, and the output stream sends `event: skipped`. In the SDK,
  the record after the gap, from `Sessions.attach` or `Sessions.output`, carries `skippedFrom`: the
  first sequence that is gone. Records that follow on carry nothing new.
- **Bounded attach output.** `Sessions.attach` holds at most 8192 unread output records. A reader
  that falls further behind gets a `SessionAttachError` on `output`; `exit`, `write`, `resize` and
  `signal` carry on, and `exit` still resolves on the session's end even when nobody reads `output`.
- **A revoked credential stops at once.** When the control plane closes the attach socket with 1008
  (the access token was revoked or expired), `Sessions.attach` fails `exit` and `output` with a
  `SessionAttachError` carrying `closeCode: 1008` right away, instead of reopening the socket eight
  times first.
