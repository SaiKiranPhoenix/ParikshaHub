# Dependency & Service Register

> Rule 7 (`COMPLETION_BOARD.md`): Never add a dependency or external service without recording **what** it is, **why** it is used, and **what alternative was rejected**.

## External Services (Infrastructure)

| Service / Image | Purpose | Why Chosen | Alternative Rejected |
|---|---|---|---|
| PostgreSQL 17 | Primary relational store (1 DB + 1 least-privilege role per service) | Brief mandates PG; strict role isolation enforces DB boundaries; supports `ON CONFLICT`, `FOR UPDATE SKIP LOCKED`, advisory locks, partial unique indexes, triggers | MySQL (weaker advisory lock / DDL transactional semantics) |
| Redis 7 (`redis-cache`) | Ephemeral read-model / lookup cache (`allkeys-lru`) | Separates evictable lookup cache from durable state | Single Redis (cache pressure could evict locks/release pointers) |
| Redis 7 (`redis-state`) | Durable state (`AOF everysec`, `noeviction`): virtual clock, release pointer, distributed token buckets, leases | Guarantees locks, clock, and release pointers are never evicted | Postgres polling (higher latency under 20L/h lookup bursts) |
| RabbitMQ 4 | Event bus (`parikshahub.events` topic exchange), quorum work queues, TTL retry queues, DLQ, urgent/bulk priority lanes | Native competing consumers, DLQ, TTL retry, priority lanes; light ops in single-VM Compose | Kafka (heavy ops, lacks native DLQ and priority lanes; replay lives in `parikshahub_audit_svc`) |
| MinIO (`pgsty/minio` S3-compatible mirror, pinned by digest) | S3-compatible local object storage (`sheets`, `cards`, `photos`, `exports`, `results`) | Zero-cost local S3 API; code uses AWS SDK v3 so production swaps seamlessly; uses public `pgsty/minio` mirror since official Docker Hub MinIO tags restricted anonymous pulls | Local filesystem (not horizontally scalable across worker replicas) |
| Mailpit | Local SMTP sink + HTTP API for notification assertions | Fast deterministic email sink for the 3rd notification channel and verification | Real SMTP provider (cost, rate limits, external flakiness in automated tests) |
| Caddy 2 | Edge reverse proxy, automatic TLS, HTTP/2, static UI serving | Zero-config auto-TLS for public VM deployment | Nginx + Certbot (more moving parts for automatic TLS renewal) |
| OpenTelemetry Collector + Jaeger + Prometheus + Grafana | Distributed tracing, metrics scraping, dashboards | Traces `correlationId` / `traceparent` across HTTP and AMQP boundaries | Ad-hoc logs only (harder to prove cross-service causality) |
| `grafana/k6` | Result-day & admit-card burst load testing (`tools` & `loadtest` profile) | Scriptable JS load profiles with p95/error-rate thresholds runnable directly in Compose | JMeter / Locust (heavier JVM/Python footprint inside container) |
| `parikshahub-ops-sidecar` (Node 24 + Unix Docker socket) | Restricted container kill/restart/status control for `sysops` chaos drills (`INF-17`) | Isolates Docker socket access from application containers with constant-time token + `parikshahub-*` allowlist | Mounting `/var/run/docker.sock` directly into `control_svc` (larger blast radius) |

## Root Tooling Dependencies

| Package | Scope | Why Chosen | Alternative Rejected |
|---|---|---|---|
| `typescript` | Root dev | Brief mandates strict TypeScript across services and UI | Plain JS (no compile-time contract checks) |
| `eslint` + `typescript-eslint` + `eslint-config-prettier` | Root dev | Enforces strict typing and bans `Date.now()` / `new Date()` outside `@parikshahub/clock` | Manual code review (misses wall-clock leaks) |
| `prettier` | Root dev | Consistent formatting across monorepo | StandardJS / Biome (ESLint + Prettier integrates cleanly with `typescript-eslint` projectService) |
| `husky` + `@commitlint/cli` + `@commitlint/config-conventional` | Root dev | Enforces conventional commits and pre-commit lint/typecheck/board checks | Unchecked git hooks (easy to drift from commit hygiene) |
| `vitest` + `@vitest/coverage-v8` | Root dev | Fast native ESM/TS unit, integration, and property test runner | Jest (ESM + TS workspace friction) |
| `tsx` | Root dev | Fast TS execution for dev mode and tooling scripts | `ts-node` (slower, fragile with Node 24 ESM) |

## Shared Package Runtime Dependencies

| Package | Scope | Why Chosen | Alternative Rejected |
|---|---|---|---|
| `zod` | `@parikshahub/config`, `@parikshahub/contracts`, `@parikshahub/http`, services | Single schema definition yielding runtime validation, TypeScript types, and OpenAPI JSON schemas | Joi / Yup (weaker TS inference and OpenAPI export) |
| `zod-to-json-schema` | `@parikshahub/contracts` | Converts Zod schemas to JSON Schema for OpenAPI generation | Hand-written OpenAPI YAML (drifts from runtime validators) |
| `decimal.js` | `@parikshahub/marks`, `parikshahub_merit_svc` | Arbitrary-precision decimal arithmetic with explicit `ROUND_HALF_UP` for normalisation without IEEE-754 float drift | Native JS `number` (precision drift on SD/mean division) |
| `pg` + `drizzle-orm` | `@parikshahub/db`, all stateful services | Typed PostgreSQL queries with full SQL control for `FOR UPDATE SKIP LOCKED`, advisory locks, partial unique indexes, and triggers | Prisma (hides concurrency primitives and adds heavy runtime engine) |
| `amqplib` | `@parikshahub/outbox`, `@parikshahub/queue`, workers | Native AMQP 0-9-1 client supporting publisher confirms, prefetch back-pressure, DLX/TTL retry routing, and priority queues | High-level wrappers hiding confirm callbacks and manual ack control |
| `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` | `@parikshahub/storage`, `registration`, `admitcard`, `scanning`, `results` | Standard S3 SDK speaking solely S3 APIs so local MinIO swaps cleanly to cloud object storage | MinIO proprietary SDK (vendor lock-in) |
| `express` (v5) + `helmet` | `@parikshahub/http`, all HTTP services | Brief names Express; v5 natively propagates async route errors; Helmet hardens security headers | Fastify (avoided unprompted framework deviation from brief) |
| `pino` + `prom-client` | `@parikshahub/telemetry`, all services | High-throughput structured JSON logging with path-based PII redaction + Prometheus metrics scraping | Winston (slower JSON serialization; weaker redaction) |
| `ioredis` | `control`, `gateway`, `query`, `notification`, `admitcard` | Mature Node Redis client with pipelining, pub/sub, and Lua script execution for distributed token buckets & release pointers | `node-redis` (heavier TS type wrappers for Lua commands) |
| `supertest` | Unit/integration test devDep | In-process Express HTTP assertion without binding ephemeral sockets | Live-port polling in unit tests (slower, port collisions) |
| `pdfkit` + `qrcode` | `parikshahub_admitcard_svc` | In-process PDF generation + QR PNG embedding for 9-lakh scale without headless Chromium memory/process overhead | Puppeteer / Playwright PDF rendering (too slow and RAM-heavy for 9L cards) |
| `fast-check` | `allocation`, `payments`, `scoring`, `merit`, `scanning` tests | Property-based testing with shrinking and seed replay for core invariants | Example-only unit tests (miss permutation & interleaving edge cases) |
| `react` + `react-dom` + `vite` + `@vitejs/plugin-react` | `apps/parikshahub_ui` | Brief mandates React + Vite SPA served statically with zero Node at runtime | Next.js (unnecessary SSR runtime complexity for static Nginx edge bundle) |
| `react-router-dom` + `@tanstack/react-query` | `apps/parikshahub_ui` | Role-guarded client routing and polling/refresh-aware server state | Ad-hoc `useEffect` fetch hooks (duplicated caching and polling boilerplate) |
| `tailwindcss` + `@tailwindcss/vite` | `apps/parikshahub_ui` | Zero-runtime utility CSS directly matching Vite 6 pipeline | Custom hand-written CSS stylesheets (slower UI iteration) |
