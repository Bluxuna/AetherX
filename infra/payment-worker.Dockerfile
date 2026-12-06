# syntax=docker/dockerfile:1
# S7-01: payment-worker image. Build from the repository root:
#   docker build -f infra/payment-worker.Dockerfile -t aetherx/payment-worker:local .
# The context is limited by payment-worker.Dockerfile.dockerignore (an allowlist:
# no .env files, keys, node_modules, or build output). The image holds no
# secret: the Devnet test key is mounted at run time (/run/secrets/payment_key)
# and the database URL comes from the private env file.

ARG NODE_IMAGE=node:24.14.0-alpine@sha256:7fddd9ddeae8196abf4a3ef2de34e11f7b1a722119f91f28ddf1e99dcafdf114

# Compile the worker and the workspace packages it references.
FROM ${NODE_IMAGE} AS build
WORKDIR /src
RUN npm install -g pnpm@8.15.0 --no-fund --no-audit
COPY . .
RUN pnpm install --frozen-lockfile --filter "@aetherx/payment-worker..." \
 && pnpm exec tsc -b apps/payment-worker

# Production dependencies only, then the compiled output on top.
FROM ${NODE_IMAGE} AS prod
WORKDIR /src
RUN npm install -g pnpm@8.15.0 --no-fund --no-audit
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "@aetherx/payment-worker..."
COPY --from=build /src/apps/payment-worker/dist apps/payment-worker/dist
COPY --from=build /src/packages/config/dist packages/config/dist
COPY --from=build /src/packages/db/dist packages/db/dist
COPY --from=build /src/packages/domain/dist packages/domain/dist
COPY --from=build /src/packages/protocol/dist packages/protocol/dist
COPY --from=build /src/packages/solana/dist packages/solana/dist

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod --chown=root:root /src/package.json ./package.json
COPY --from=prod --chown=root:root /src/node_modules ./node_modules
COPY --from=prod --chown=root:root /src/packages ./packages
COPY --from=prod --chown=root:root /src/apps/payment-worker ./apps/payment-worker
COPY --from=prod --chown=root:root /src/infra/devnet/bootstrap.json ./infra/devnet/bootstrap.json
USER node
CMD ["node", "apps/payment-worker/dist/main.js"]
