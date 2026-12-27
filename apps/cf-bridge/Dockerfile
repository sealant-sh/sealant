# The one runtime class this bridge launches: Cloudflare's sandbox base plus the static sealantd
# daemon (and its socat relay binary) from the released image — the same binary every other
# runtime family boots. Images are fixed at deploy time on Cloudflare, so per-blueprint image
# builds do not apply here; the launch request's `image` field is recorded, not honored.
FROM docker.io/cloudflare/sandbox:next
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.22.0-next.250@sha256:d2574ac3a5fcea15346aeba3fd15341274682b9e77ad72a946767372d90d6538 /usr/local/bin/sealantd /usr/local/bin/sealantd
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.22.0-next.250@sha256:d2574ac3a5fcea15346aeba3fd15341274682b9e77ad72a946767372d90d6538 /usr/local/bin/socat /usr/local/bin/socat
