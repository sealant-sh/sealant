---
"@sealant/api-contracts": patch
"@sealant/sdk": patch
---

Add Effect v4-idiomatic `isRetryable` / `retryAfter` getters on transient `@sealant/api-contracts`
`Schema.TaggedError` classes and enforce default per-attempt read timeouts plus capped, jittered
Effect HTTP retry middleware on safe reads (`GET`/`HEAD`) and idempotent writes in `@sealant/sdk`.
