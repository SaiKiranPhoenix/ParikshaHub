FROM node:24-alpine AS builder
WORKDIR /app

RUN corepack enable

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/@parikshahub/clock/package.json packages/@parikshahub/clock/tsconfig.json packages/@parikshahub/clock/
COPY packages/@parikshahub/contracts/package.json packages/@parikshahub/contracts/tsconfig.json packages/@parikshahub/contracts/
COPY apps/parikshahub_ui/package.json apps/parikshahub_ui/tsconfig.json apps/parikshahub_ui/

RUN pnpm install --frozen-lockfile --filter @parikshahub/clock --filter @parikshahub/contracts --filter @parikshahub/parikshahub_ui

COPY packages/@parikshahub/clock/src packages/@parikshahub/clock/src
COPY packages/@parikshahub/contracts/src packages/@parikshahub/contracts/src
COPY apps/parikshahub_ui apps/parikshahub_ui

RUN pnpm --filter @parikshahub/clock build && pnpm --filter @parikshahub/contracts build && pnpm --filter @parikshahub/parikshahub_ui build

FROM nginx:1.27-alpine AS runtime
COPY apps/parikshahub_ui/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/parikshahub_ui/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
