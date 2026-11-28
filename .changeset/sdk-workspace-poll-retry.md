---
"@sealant/sdk": patch
---

Retry transient transport and 5xx errors during `workspace.ready()` and `workspace.stop()` status
polling instead of failing a healthy launch on a single control-plane hiccup.
