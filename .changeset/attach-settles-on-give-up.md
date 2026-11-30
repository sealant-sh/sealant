---
"@sealant/sdk": patch
---

`session.attach()` no longer hangs once its socket is given up on. When the attach socket is cut too
many times in a row without output, `closed` resolves `"closed"`, `exit` resolves `null`, and
`output` yields every record already received before it throws. An attachment that ends, on the
session's `end` or by giving up, now releases its socket by itself, without a `close()`; calling
`close()` afterwards does nothing.
