# Shared multi-stage Dockerfile for all ParikshaHub Node.js services & simulators
# Usage: docker build --build-arg SERVICE=services/parikshahub_gateway_svc -t parikshahub-gateway .

ARG NODE_VERSION=24.15.0
FROM node:${NODE_VERSION}-alpine AS base

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@11.22.0 --activate

WORKDIR /app

FROM base AS deps
COPY pnpm-workspace.yaml package.json tsconfig.base.json tsconfig.json ./
COPY pnpm-lock.yaml* ./
COPY apps/parikshahub_ui/package.json apps/parikshahub_ui/package.json
COPY packages/@parikshahub/ packages/@parikshahub/
COPY services/ services/
COPY simulators/ simulators/
COPY tools/ tools/
RUN pnpm install --frozen-lockfile || pnpm install --no-frozen-lockfile
RUN pnpm exec tsc -b packages/@parikshahub/*

FROM base AS prod-deps
COPY pnpm-workspace.yaml package.json ./
COPY pnpm-lock.yaml* ./
COPY apps/parikshahub_ui/package.json apps/parikshahub_ui/package.json
COPY packages/@parikshahub/ packages/@parikshahub/
COPY services/ services/
COPY simulators/ simulators/
COPY tools/ tools/
RUN mkdir -p /tmp/shim && printf '#!/bin/sh\nexit 0\n' > /tmp/shim/husky && chmod +x /tmp/shim/husky \
  && PATH="/tmp/shim:$PATH" sh -c 'pnpm install --prod --frozen-lockfile || pnpm install --prod --no-frozen-lockfile' \
  && rm -rf /tmp/shim

FROM prod-deps AS prod-packages
COPY --from=deps /app/packages/@parikshahub /tmp/built-pkgs
RUN for d in /tmp/built-pkgs/*; do name=$(basename "$d"); cp -a "$d/dist" "/app/packages/@parikshahub/$name/dist"; done \
  && rm -rf /tmp/built-pkgs /app/packages/@parikshahub/*/src

FROM deps AS build
ARG SERVICE
RUN test -n "$SERVICE" || (echo "SERVICE build-arg is required" && exit 1)
RUN pnpm --filter "./${SERVICE}" build

FROM deps AS workspace-runner
RUN addgroup -g 10001 -S parikshahub && adduser -u 10001 -S parikshahub -G parikshahub
ARG SERVICE
RUN test -n "$SERVICE" || (echo "SERVICE build-arg is required" && exit 1)
RUN pnpm --filter "./services/*" build && pnpm --filter "./simulators/*" build && pnpm --filter "./${SERVICE}" build
WORKDIR /app/${SERVICE}
USER parikshahub

FROM node:${NODE_VERSION}-alpine AS runner
RUN addgroup -g 10001 -S parikshahub && adduser -u 10001 -S parikshahub -G parikshahub

WORKDIR /app
ENV NODE_ENV=production

COPY --from=prod-packages --chown=parikshahub:parikshahub /app/node_modules ./node_modules
COPY --from=prod-packages --chown=parikshahub:parikshahub /app/packages/@parikshahub ./packages/@parikshahub

ARG SERVICE
ENV SERVICE_PATH=${SERVICE}

COPY --from=prod-packages --chown=parikshahub:parikshahub /app/${SERVICE} ./${SERVICE}
COPY --from=build --chown=parikshahub:parikshahub /app/${SERVICE}/dist ./${SERVICE}/dist

WORKDIR /app/${SERVICE}
USER parikshahub

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
