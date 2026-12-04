# SSH gateway. Multi-stage: the builder esbuild-bundles the gateway into one JS file (ssh2 kept
# external — it has native bindings); the runtime is a slim node image with just ssh2 installed. Runs
# `node dist/index.js` — no tsx, no monorepo source.
FROM node:24-bookworm-slim AS builder

ENV PNPM_HOME=/pnpm
ENV PATH=${PNPM_HOME}:${PATH}
RUN corepack enable
WORKDIR /app

COPY . .
# QEMU-emulated arm64 builds are slow enough that pnpm's default registry fetch timeout trips
# (ERR_PNPM_BROKEN_METADATA_JSON, twice on the v0.17.0 release) — give the fetch real room.
RUN pnpm config set fetch-timeout 600000 && pnpm config set fetch-retries 5
# Bound to the committed pnpm-lock.yaml: an image never resolves a dependency the lockfile did not
# name, so a package published after the commit (a prerelease of our own included) cannot drift in.
RUN pnpm install --frozen-lockfile
# The release this build's errors report and its source maps are uploaded under
# (`sealant-server@<version>`, passed by CI). Unset in a local build, which then reads SENTRY_RELEASE
# from its environment at run time.
ARG SENTRY_RELEASE=""
RUN pnpm --filter @sealant/ssh-gateway build
# ssh2 as pnpm installed it, with `patches/ssh2@1.17.0.patch` applied, for the runtime below.
RUN cp -rL apps/ssh-gateway/node_modules/ssh2/lib /staged-ssh2-lib

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
# No Docker CLI and no docker.sock: the gateway reaches workspaces only through the §2.2 bind-mounted
# control sockets (unix://), so a gateway compromise can never touch the host Docker daemon.
# ssh2 has native bindings and is kept out of the bundle; install just it (skip the optional
# cpu-features native addon — ssh2 runs without it). Exact: the version pnpm-lock.yaml resolves for
# apps/ssh-gateway, so the runtime carries the ssh2 the bundle was built and tested against.
RUN npm install --omit=dev --omit=optional ssh2@1.17.0 && npm cache clean --force
# npm does not apply pnpm's patches: replace ssh2's code with the patched copy, which keeps a held
# stderr chunk from being stranded behind stdout (and stale stdout from being sent twice).
COPY --from=builder /staged-ssh2-lib ./node_modules/ssh2/lib
COPY --from=builder /app/apps/ssh-gateway/dist ./dist
CMD ["node", "dist/index.js"]
