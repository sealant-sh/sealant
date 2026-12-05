---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

`sealant.close()` now ends every stream still being read (session output, workspace logs) before it
resolves. A `for await` loop over one finishes instead of waiting on a client that has closed.
