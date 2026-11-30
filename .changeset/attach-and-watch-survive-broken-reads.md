---
"@sealant/sdk": patch
---

An attachment whose socket read breaks unexpectedly (a frame the SDK cannot read, a bug) now fails
with `SessionAttachError` instead of hanging: `exit` and `output` both fail, and an attach still
opening fails too. An event watch whose push channel breaks the same way returns at once and wakes
its waiters on their `poll`, instead of waiting out its subscribe timeout first and with nothing
logged.
