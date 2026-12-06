---
"@sealant/sdk": patch
---

Breaking out of a `for await` over an SDK stream while its first pull is still connecting now ends
the stream for good: that pull and any later `next()` report done, where before they could still
deliver events.
