---
"@sealant/sdk": patch
---

When the event push behind a wait is stopped by an interruption, the interruption now ends it
without first switching the waits to polling. A push that ends any other way still leaves waits
reading on their poll, as before.
