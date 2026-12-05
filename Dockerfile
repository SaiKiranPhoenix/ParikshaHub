# syntax=docker/dockerfile:1.7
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

FROM deps AS build
ARG SERVICE
RUN test -n "$SERVICE" || (echo "SERVICE build-arg is required" && exit 1)
RUN pnpm -r --filter "./packages/@parikshahub/*" build || true
RUN pnpm --filter "./${SERVICE}"... build
RUN pnpm --filter "./${SERVICE}" deploy --prod --legacy /prod-app

FROM node:${NODE_VERSION}-alpine AS runner
RUN addgroup -g 10001 -S parikshahub && adduser -u 10001 -S parikshahub -G parikshahub

WORKDIR /app
ENV NODE_ENV=production
ARG SERVICE
ENV SERVICE_PATH=${SERVICE}

COPY --from=build --chown=parikshahub:parikshahub /prod-app ./
USER parikshahub

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
