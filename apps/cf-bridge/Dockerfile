# The one runtime class this bridge launches: Cloudflare's sandbox base plus the static sealantd
# daemon (and its socat relay binary) from the released image — the same binary every other
# runtime family boots. Images are fixed at deploy time on Cloudflare, so per-blueprint image
# builds do not apply here; the launch request's `image` field is recorded, not honored.
FROM docker.io/cloudflare/sandbox:next
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.21.0-next.241@sha256:f79a10e12fae221c7fb54e55296ca6081d5a233b3a2ab3f052a21c758ff91517 /usr/local/bin/sealantd /usr/local/bin/sealantd
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.21.0-next.241@sha256:f79a10e12fae221c7fb54e55296ca6081d5a233b3a2ab3f052a21c758ff91517 /usr/local/bin/socat /usr/local/bin/socat
