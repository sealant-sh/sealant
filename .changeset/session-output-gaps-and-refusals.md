---
"@sealant/sdk": minor
"@sealant/api-contracts": minor
---

`session.output()` in the Promise SDK reads gaps and refusals as `@sealant/sdk/effect` does, and
sealant pins sealantd `0.21.0-next.240`.

- **Output the control plane says is gone is named.** When records were lost from the run's record
  or withheld by its output budget, the next chunk carries `skippedFrom`, the first sequence that is
  gone, and a reconnect asks from after the gap instead of asking for it again. Output skipped just
  before the session ended comes as a last chunk with no bytes.
- **A stream the control plane ends for good throws at once.** When the access token the stream was
  opened with is revoked or expires, `output()` throws a `SealantApiError` with code
  `SealantStreamRefusedError` and reason `revoked`. A reconnect refused with 401, 403, 404 or
  another status that asking again cannot change throws the same error with its `status`, where it
  used to try ten more times and then fall back to polling.
- **Interrupting a request to a workspace cancels it.** sealant's requests to sealantd stop waiting
  when the request that made them is cancelled or times out, and carry no trace context while
  telemetry is off.
