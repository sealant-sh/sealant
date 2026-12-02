# The one runtime class this bridge launches: Cloudflare's sandbox base plus the static sealantd
# daemon (and its socat relay binary) from the released image — the same binary every other
# runtime family boots. Images are fixed at deploy time on Cloudflare, so per-blueprint image
# builds do not apply here; the launch request's `image` field is recorded, not honored.
FROM docker.io/cloudflare/sandbox:next
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.21.0-next.233@sha256:c34e993f688315c888884c8624acd067c773f5e8922ffe7ee15a716fb27596e1 /usr/local/bin/sealantd /usr/local/bin/sealantd
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.21.0-next.233@sha256:c34e993f688315c888884c8624acd067c773f5e8922ffe7ee15a716fb27596e1 /usr/local/bin/socat /usr/local/bin/socat
