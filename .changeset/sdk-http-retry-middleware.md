---
"@sealant/api-contracts": patch
"@sealant/sdk": patch
---

Add `retryable` markers on transient `@sealant/api-contracts` `Schema.TaggedError` classes and
enforce default per-attempt read timeouts plus bounded Effect HTTP retry middleware on safe reads
(`GET`/`HEAD`) and idempotent writes in `@sealant/sdk`.
