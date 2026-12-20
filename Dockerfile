# syntax=docker/dockerfile:1.10

# Base image only; pnpm self-manages to the `packageManager` version in package.json.
ARG PNPM_VERSION=12.14.0
ARG NODE_VERSION=26
ARG TURBO_VERSION=2.11.9

FROM ghcr.io/pnpm/pnpm:${PNPM_VERSION} AS base

ARG NODE_VERSION
ARG TURBO_VERSION

RUN pnpm runtime set node ${NODE_VERSION} -g --config.store-dir=/pnpm/runtime-store

WORKDIR /app

ENV TURBO_TELEMETRY_DISABLED=1

# Run dlx outside the workspace. The base pnpm cannot parse its peer overrides before switching versions.
FROM base AS pruner
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store,sharing=locked \
    cd /tmp && pnpm dlx turbo@${TURBO_VERSION} prune web server @reactive-resume/tooling --cwd=/app --docker

FROM base AS builder
COPY --from=pruner /app/out/json/ ./
COPY --from=pruner /app/out/pnpm-lock.yaml ./pnpm-lock.yaml
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile

COPY --from=pruner /app/out/full/ ./
# The fork commit shown beside the version (Settings, homepage footer); pass --build-arg APP_COMMIT=$(git rev-parse --short=9 HEAD).
ARG APP_COMMIT=""
# Turbo hashes these root files as a checkout has them; prune rewrites package.json and leaves the rest out.
# .gitignore keeps node_modules out of the hashes, as git does.
COPY --from=pruner /app/package.json /app/.gitignore /app/vite.config.ts /app/vitest.setup.ts /app/vitest.shared.mts ./
# With TURBO_TEAM and a TURBO_TOKEN secret, builds reuse and share Turbo's remote cache; without them, they build.
# The token is a secret mount: build args are recorded in the published provenance.
ARG TURBO_TEAM
RUN --mount=type=secret,id=TURBO_TOKEN,env=TURBO_TOKEN \
    TURBO_TEAM=${TURBO_TEAM} pnpm turbo run build --filter=web --filter=server
# Brotli copies of the web app's text files and WASM, which the server sends to browsers that accept brotli.
COPY --from=pruner /app/tooling/docker/precompress.mjs ./tooling/docker/precompress.mjs
RUN node tooling/docker/precompress.mjs apps/web/dist

FROM base AS runtime-pruner
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store,sharing=locked \
    cd /tmp && pnpm dlx turbo@${TURBO_VERSION} prune server --cwd=/app --docker

FROM base AS runtime-deps
COPY --from=runtime-pruner /app/out/json/ ./
COPY --from=runtime-pruner /app/out/pnpm-lock.yaml ./pnpm-lock.yaml
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store,sharing=locked \
    pnpm install --prod --frozen-lockfile

# Both targets ship the same server, web assets, production dependencies and migrations.
FROM scratch AS runtime-files
WORKDIR /app
COPY --from=runtime-deps /app/node_modules ./node_modules
COPY --from=pruner /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=runtime-deps /app/apps/server/package.json ./apps/server/package.json
COPY --from=runtime-deps /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=builder /app/apps/web/dist ./apps/web/dist
COPY --from=builder /app/apps/web/dist-prerender ./apps/web/dist-prerender
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=pruner /app/migrations ./migrations

# Build with --target cloudron. The startup script needs a shell, find and setpriv
# to prepare Cloudron's root-owned data volume and drop privileges.
FROM node:${NODE_VERSION}-slim AS cloudron

ARG APP_REVISION
ENV APP_REVISION=${APP_REVISION}

LABEL maintainer="aiordanescu"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.title="All That Work"
LABEL org.opencontainers.image.description="A free and open-source resume builder."
LABEL org.opencontainers.image.vendor="Alexandru Iordanescu"
LABEL org.opencontainers.image.url="https://github.com/allthatwork/allthatwork"
LABEL org.opencontainers.image.documentation="https://docs.rxresu.me"
LABEL org.opencontainers.image.source="https://github.com/allthatwork/allthatwork"

ENV NODE_ENV="production" \
    PORT=3000 \
    LOCAL_STORAGE_PATH=/app/data

WORKDIR /app
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/* /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    && mkdir -p /app/data && chown node:node /app/data

COPY --from=runtime-files --chown=node:node /app/ /app/
COPY --chmod=755 apps/server/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

EXPOSE 3000/tcp
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT ?? 3000}/api/health`).then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1));"]

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "apps/server/dist/index.mjs"]

# The default build uses the signed multi-platform index and inherits /nodejs/bin/node as its entrypoint.
FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661 AS runtime

ARG APP_REVISION
ENV APP_REVISION=${APP_REVISION}

LABEL maintainer="aiordanescu"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.title="All That Work"
LABEL org.opencontainers.image.description="A free and open-source resume builder."
LABEL org.opencontainers.image.vendor="Alexandru Iordanescu"
LABEL org.opencontainers.image.url="https://github.com/allthatwork/allthatwork"
LABEL org.opencontainers.image.documentation="https://docs.rxresu.me"
LABEL org.opencontainers.image.source="https://github.com/allthatwork/allthatwork"

# Compose also invokes node by name for its health check.
ENV PATH="/nodejs/bin:${PATH}" \
    NODE_ENV="production" \
    PORT=3000 \
    LOCAL_STORAGE_PATH=/app/data

COPY --from=runtime-files /app/ /app/
USER 65532:65532
# BuildKit creates the upload directory as the runtime user. The application files stay root-owned.
WORKDIR /app/data
WORKDIR /app

RUN --mount=type=bind,source=apps/server/docker-runtime-check.mjs,target=/app/apps/server/docker-runtime-check.mjs \
    ["/nodejs/bin/node", "apps/server/docker-runtime-check.mjs"]

EXPOSE 3000/tcp
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD ["/nodejs/bin/node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT ?? 3000}/api/health`).then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1));"]

CMD ["apps/server/dist/index.mjs"]
