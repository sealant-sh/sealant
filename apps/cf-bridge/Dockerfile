# The one runtime class this bridge launches: Cloudflare's sandbox base plus the static sealantd
# daemon (and its socat relay binary) from the released image — the same binary every other
# runtime family boots. Images are fixed at deploy time on Cloudflare, so per-blueprint image
# builds do not apply here; the launch request's `image` field is recorded, not honored.
FROM docker.io/cloudflare/sandbox:next
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd:0.21.0@sha256:d75de0569f80d0f51a3b5bb1dd9b20e0087ce1028066cded6dcf202897e24d33 /usr/local/bin/sealantd /usr/local/bin/sealantd
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd:0.21.0@sha256:d75de0569f80d0f51a3b5bb1dd9b20e0087ce1028066cded6dcf202897e24d33 /usr/local/bin/socat /usr/local/bin/socat
