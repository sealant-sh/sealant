---
"@sealant/api-contracts": minor
"@sealant/sdk": minor
---

Run inference on a connected Antigravity account: `inference.respond()` takes
`credentials: { antigravity: true }` or an account's name or id. JSON responses work with and
without a schema, and answers carry `usage` and `receipt`. Caller-defined `tools` are refused, as on
Codex. A `profile` with no Claude or Codex account now falls back to its Antigravity one.
`features().inferenceAntigravity` says whether the control plane supports it; without it the SDK
sends nothing and throws `inference-antigravity-unsupported`.
