---
"@sealant/sdk": patch
---

Stable releases now publish Boat's resource gateway as `ghcr.io/sealant-sh/sealant-boat-gateway`, at
`:<version>` and `:latest`, alongside the four self-host images. Before this, it was published only
as `sealant-boat-gateway-next` on the `next` channel. The release's npm publish now waits up to five
and a half minutes for each package's `dist.integrity` to read back, long enough for npm to finish
processing the provenance.
