# syntax=docker/dockerfile:1
# S7-01: application image for the setup job, the API (dashboard + coordinator),
# and the provider agents. Build from the repository root:
#   docker build -f infra/app.Dockerfile -t aetherx/app:local .
# The context is limited by app.Dockerfile.dockerignore (an allowlist: no .env
# files, keys, node_modules, or build output). The image holds no secret and no
# payment-worker code: identity keys, tokens, and database passwords are mounted
# at run time under /run/secrets, and each process gets its own env file.

ARG NODE_IMAGE=node:24.14.0-alpine@sha256:7fddd9ddeae8196abf4a3ef2de34e11f7b1a722119f91f28ddf1e99dcafdf114

# Compile the API, the service agent, the packages they reference, and the web assets.
FROM ${NODE_IMAGE} AS build
WORKDIR /src
RUN npm install -g pnpm@8.15.0 --no-fund --no-audit
COPY . .
RUN pnpm install --frozen-lockfile --filter "@aetherx/api..." --filter "@aetherx/service-agent..." --filter "@aetherx/web..." \
 && pnpm exec tsc -b apps/api apps/service-agent \
 && pnpm --filter @aetherx/web build

# Production dependencies only, then the compiled output on top.
FROM ${NODE_IMAGE} AS prod
WORKDIR /src
RUN npm install -g pnpm@8.15.0 --no-fund --no-audit
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "@aetherx/api..." --filter "@aetherx/service-agent..."
COPY --from=build /src/apps/api/dist apps/api/dist
COPY --from=build /src/apps/service-agent/dist apps/service-agent/dist
COPY --from=build /src/apps/web/site apps/web/site
COPY --from=build /src/packages/config/dist packages/config/dist
COPY --from=build /src/packages/db/dist packages/db/dist
COPY --from=build /src/packages/domain/dist packages/domain/dist
COPY --from=build /src/packages/llm/dist packages/llm/dist
COPY --from=build /src/packages/protocol/dist packages/protocol/dist

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod --chown=root:root /src/package.json ./package.json
COPY --from=prod --chown=root:root /src/node_modules ./node_modules
COPY --from=prod --chown=root:root /src/packages ./packages
COPY --from=prod --chown=root:root /src/apps/api ./apps/api
COPY --from=prod --chown=root:root /src/apps/service-agent ./apps/service-agent
COPY --from=prod --chown=root:root /src/apps/web/site ./apps/web/site
COPY --from=prod --chown=root:root /src/infra/stack.json ./infra/stack.json
USER node
CMD ["node", "apps/api/dist/main.js"]
