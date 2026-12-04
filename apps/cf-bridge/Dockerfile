# The one runtime class this bridge launches: Cloudflare's sandbox base plus the static sealantd
# daemon (and its socat relay binary) from the released image — the same binary every other
# runtime family boots. Images are fixed at deploy time on Cloudflare, so per-blueprint image
# builds do not apply here; the launch request's `image` field is recorded, not honored.
FROM docker.io/cloudflare/sandbox:next
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.21.0-next.239@sha256:467d6dc417eadf70a61aa326f23e353bf6ed38d23ec59b5f84b9b858a902371b /usr/local/bin/sealantd /usr/local/bin/sealantd
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.21.0-next.239@sha256:467d6dc417eadf70a61aa326f23e353bf6ed38d23ec59b5f84b9b858a902371b /usr/local/bin/socat /usr/local/bin/socat
