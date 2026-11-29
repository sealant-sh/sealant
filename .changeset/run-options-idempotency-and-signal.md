---
"@sealant/sdk": minor
"@sealant/api-contracts": minor
---

`harness.run()` and `harness.start()` now honour `RunOptions`. With `idempotencyKey`, the create
sends the `idempotency-key` header: calling again with the same key answers the run the first call
started instead of starting another, and a create lost to a dropped connection is retried safely. A
key used before for a run in another workspace is refused. Aborting `signal` stops the call and
rejects it with `signal.reason`; the run itself is not cancelled and goes on, so pass an
`idempotencyKey` too to pick it up again. `POST /v1/runs` takes the `idempotency-key` header
(`createRunHeadersSchema`).
