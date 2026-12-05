FROM grafana/k6:0.56.0 AS k6bin

FROM node:24.15.0-alpine AS tools
RUN apk add --no-cache bash curl docker-cli docker-cli-compose postgresql17-client

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@11.22.0 --activate

COPY --from=k6bin /usr/bin/k6 /usr/local/bin/k6

WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

RUN chmod +x /app/tools/docker-tools-entrypoint.sh
ENTRYPOINT ["/app/tools/docker-tools-entrypoint.sh"]
CMD ["test"]
