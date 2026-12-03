# The one runtime class this bridge launches: Cloudflare's sandbox base plus the static sealantd
# daemon (and its socat relay binary) from the released image — the same binary every other
# runtime family boots. Images are fixed at deploy time on Cloudflare, so per-blueprint image
# builds do not apply here; the launch request's `image` field is recorded, not honored.
FROM docker.io/cloudflare/sandbox:next
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.21.0-next.237@sha256:8d4c21225da2ed2c887b02c385baf2c004696fb460e88ac8a66cda15a061f13a /usr/local/bin/sealantd /usr/local/bin/sealantd
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.21.0-next.237@sha256:8d4c21225da2ed2c887b02c385baf2c004696fb460e88ac8a66cda15a061f13a /usr/local/bin/socat /usr/local/bin/socat
