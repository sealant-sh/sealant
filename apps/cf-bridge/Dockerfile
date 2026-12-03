# The one runtime class this bridge launches: Cloudflare's sandbox base plus the static sealantd
# daemon (and its socat relay binary) from the released image — the same binary every other
# runtime family boots. Images are fixed at deploy time on Cloudflare, so per-blueprint image
# builds do not apply here; the launch request's `image` field is recorded, not honored.
FROM docker.io/cloudflare/sandbox:next
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.21.0-next.235@sha256:9d72116aa2ab500cf8facbac9bab4f10d9160b96ad0810bc6f0290c1213324e6 /usr/local/bin/sealantd /usr/local/bin/sealantd
COPY --chmod=755 --from=ghcr.io/sealant-sh/sealantd-next:0.21.0-next.235@sha256:9d72116aa2ab500cf8facbac9bab4f10d9160b96ad0810bc6f0290c1213324e6 /usr/local/bin/socat /usr/local/bin/socat
